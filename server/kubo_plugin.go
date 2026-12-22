// RoverTheater2 integration with pinned Kubo v0.40.0.
// The control API is loopback-only; media uses ordinary Bitswap, and only
// installations seen in MRR presence stay connected: Node writes their peer
// IDs to rt2-peers.json and every other connection is closed.
// No relay, hole punching or reachability probes: peers dial each other
// on the LAN or at the address and port their operator gives.
package loader

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/ipfs/boxo/ipld/merkledag"
	uio "github.com/ipfs/boxo/ipld/unixfs/io"
	"github.com/ipfs/go-cid"
	format "github.com/ipfs/go-ipld-format"
	"github.com/ipfs/kubo/core"
	"github.com/ipfs/kubo/plugin"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/core/protocol"
)

const catalogProtocol = protocol.ID("/rovertheater2/catalog/8")
const catalogMax = 16 << 20

// Own the plugin's repository path, loopback control listener and the
// installations allowed to connect.
type rt2Network struct {
	repo    string
	server  *http.Server
	mu      sync.Mutex
	stamp   time.Time
	allowed map[peer.ID]bool
}

// Whether a peer is an installation seen in MRR presence, rereading the
// list when Node has replaced it. No list allows no one.
func (p *rt2Network) admits(id peer.ID) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	file := p.repo + "/rt2-peers.json"
	if stat, err := os.Stat(file); err != nil {
		p.allowed = nil
	} else if !stat.ModTime().Equal(p.stamp) {
		p.stamp = stat.ModTime()
		var ids []string
		data, err := os.ReadFile(file)
		p.allowed = map[peer.ID]bool{}
		if err == nil && len(data) <= 1<<20 && json.Unmarshal(data, &ids) == nil {
			for _, s := range ids {
				if id, err := peer.Decode(s); err == nil {
					p.allowed[id] = true
				}
			}
		}
	}
	return p.allowed[id]
}

// Blocks for one reader, fetched one at a time in order. Kubo's own reader
// asks for ten blocks at once, and over a slow uplink Bitswap interleaves
// them, so the block a read or a seek needs came last: a first frame took
// 30 s at 1 Mbps, against 3 s in order. In order still reads about 20 MB/s.
type inOrder struct{ format.NodeGetter }

func (g inOrder) GetMany(ctx context.Context, cids []cid.Cid) <-chan *format.NodeOption {
	out := make(chan *format.NodeOption, len(cids))
	go func() {
		defer close(out)
		for _, c := range cids {
			n, err := g.Get(ctx, c)
			if ctx.Err() != nil {
				return
			}
			out <- &format.NodeOption{Node: n, Err: err}
			if err != nil {
				return
			}
		}
	}()
	return out
}

// Register the built-in plugin when Kubo loads its compiled-in plugin list.
func init()                                              { Preload(&rt2Network{}) }
func (*rt2Network) Name() string                         { return "rovertheater2-network" }
func (*rt2Network) Version() string                      { return "1" }
func (p *rt2Network) Init(env *plugin.Environment) error { p.repo = env.Repo; return nil }
func (p *rt2Network) Start(n *core.IpfsNode) error {
	port := os.Getenv("RT2_CONTROL_PORT")
	if port == "" {
		return nil
	}
	h := n.PeerHost
	if h == nil {
		return fmt.Errorf("online Kubo required")
	}
	// Serve the installation's one catalog (files here and cache copies), written atomically by Node.
	h.SetStreamHandler(catalogProtocol, func(s network.Stream) {
		defer s.Close()
		s.SetDeadline(time.Now().Add(30 * time.Second))
		file, err := os.Open(p.repo + "/rt2-catalog.json")
		if err != nil {
			io.WriteString(s, `{"version":8,"files":[]}`)
			return
		}
		defer file.Close()
		stat, err := file.Stat()
		if err != nil || stat.Size() > catalogMax {
			s.Reset()
			return
		}
		if _, err = io.Copy(s, file); err != nil {
			s.Reset()
		}
	})
	// Close a connection from anyone else as it opens, and every few seconds
	// those of installations that left presence.
	h.Network().Notify(&network.NotifyBundle{ConnectedF: func(_ network.Network, c network.Conn) {
		if !p.admits(c.RemotePeer()) {
			go c.Close()
		}
	}})
	go func() {
		for range time.Tick(5 * time.Second) {
			for _, c := range h.Network().Conns() {
				if !p.admits(c.RemotePeer()) {
					c.Close()
				}
			}
		}
	}()
	mux := http.NewServeMux()
	reply := func(w http.ResponseWriter, v any, err error) {
		w.Header().Set("Content-Type", "application/json")
		if err != nil {
			w.WriteHeader(502)
			v = map[string]string{"error": err.Error()}
		}
		json.NewEncoder(w).Encode(v)
	}
	// Expose actual peer connections and listen addresses to the local controller.
	mux.HandleFunc("/status", func(w http.ResponseWriter, r *http.Request) {
		type conn struct {
			ID      string
			Peer    string
			Remote  string
		}
		conns := []conn{}
		for _, c := range h.Network().Conns() {
			conns = append(conns, conn{c.ID(), c.RemotePeer().String(), c.RemoteMultiaddr().String()})
		}
		addresses := []string{}
		for _, a := range h.Addrs() {
			addresses = append(addresses, a.String())
		}
		reply(w, map[string]any{"id": h.ID().String(), "connections": conns, "addresses": addresses}, nil)
	})
	// Independently dial an advertised endpoint, using a fresh libp2p identity rather than an existing session.
	// Connect the existing Kubo host to a validated multiaddress.
	mux.HandleFunc("/dial", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" {
			w.WriteHeader(405)
			return
		}
		ai, err := peer.AddrInfoFromString(r.URL.Query().Get("address"))
		if err != nil {
			reply(w, nil, err)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
		defer cancel()
		err = h.Connect(ctx, *ai)
		reply(w, map[string]bool{"connected": err == nil}, err)
	})
	// Fetch a connected peer's catalog for the private control interface.
	mux.HandleFunc("/catalog", func(w http.ResponseWriter, r *http.Request) {
		id, err := peer.Decode(r.URL.Query().Get("peer"))
		if err != nil {
			reply(w, nil, err)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		defer cancel()
		s, err := h.NewStream(ctx, id, catalogProtocol)
		if err != nil {
			reply(w, nil, err)
			return
		}
		defer s.Close()
		s.SetDeadline(time.Now().Add(30 * time.Second))
		data, err := io.ReadAll(io.LimitReader(s, catalogMax+1))
		if err != nil || len(data) > catalogMax || !json.Valid(data) {
			reply(w, nil, fmt.Errorf("invalid remote catalog: %v", err))
			return
		}
		reply(w, json.RawMessage(data), nil)
	})
	// A file by CID with byte ranges, for mpv: from blocks here, or fetched
	// from connected installations as it is read.
	mux.HandleFunc("/media/", func(w http.ResponseWriter, r *http.Request) {
		c, err := cid.Decode(strings.TrimPrefix(r.URL.Path, "/media/"))
		if err != nil {
			http.Error(w, "invalid CID", 400)
			return
		}
		ctx := r.Context()
		blocks := inOrder{merkledag.NewSession(ctx, n.DAG)}
		root, err := blocks.Get(ctx, c)
		if err != nil {
			http.Error(w, err.Error(), 502)
			return
		}
		file, err := uio.NewDagReader(ctx, root, blocks)
		if err != nil {
			http.Error(w, err.Error(), 415)
			return
		}
		// A set type spares ServeContent reading the first block to sniff one.
		w.Header().Set("Content-Type", "application/octet-stream")
		http.ServeContent(w, r, "", time.Time{}, file)
	})
	listener, err := net.Listen("tcp", "127.0.0.1:"+port)
	if err != nil {
		return err
	}
	p.server = &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go p.server.Serve(listener)
	return nil
}
func (p *rt2Network) Close() error {
	if p.server != nil {
		p.server.Close()
	}
	return nil
}
