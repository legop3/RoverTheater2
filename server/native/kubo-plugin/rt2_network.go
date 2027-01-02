// RoverTheater2 integration with pinned Kubo v0.40.0.
// The control API is loopback-only; media uses ordinary Bitswap.
// Peers dial each other on the LAN or at the address and port their operator
// gives. One that cannot be reached is reached through an installation it is
// connected to: every installation relays for the others, and Kubo's hole
// punching then tries a direct connection.
package loader

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/ipfs/boxo/ipld/merkledag"
	uio "github.com/ipfs/boxo/ipld/unixfs/io"
	"github.com/ipfs/go-cid"
	"github.com/ipfs/kubo/core"
	"github.com/ipfs/kubo/plugin"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/p2p/protocol/circuitv2/relay"
)

// Own the plugin's loopback control listener, the relay and this
// installation's relay slots on the others, by when each expires.
type rt2Network struct {
	server *http.Server
	relay  *relay.Relay
	stop   context.CancelFunc
	mu     sync.Mutex
	slots  map[peer.ID]time.Time
	reads  []*read
	readID int64
	// The read each play is on, to end when the player reads elsewhere.
	plays map[string]*context.CancelFunc
}

// Register the built-in plugin when Kubo loads its compiled-in plugin list.
func init()                                        { Preload(&rt2Network{}) }
func (*rt2Network) Name() string                   { return "rovertheater2-network" }
func (*rt2Network) Version() string                { return "1" }
func (*rt2Network) Init(*plugin.Environment) error { return nil }
func (p *rt2Network) Start(n *core.IpfsNode) error {
	port := os.Getenv("RT2_CONTROL_PORT")
	if port == "" {
		return nil
	}
	p.plays = map[string]*context.CancelFunc{}
	mux := http.NewServeMux()
	// A file by CID with byte ranges, for mpv: from blocks here, or fetched
	// from connected installations as it is read.
	mux.HandleFunc("/media/", func(w http.ResponseWriter, r *http.Request) {
		c, err := cid.Decode(strings.TrimPrefix(r.URL.Path, "/media/"))
		if err != nil {
			http.Error(w, "invalid CID", 400)
			return
		}
		// A player reads one place at a time: a new read of the same play
		// (mpv seeking, or opening a file whose index is at its end) ends the
		// one before, which then asks for no more blocks. mpv kept an
		// abandoned read from the start open while it read the end, and the
		// end's one block came after nine blocks it did not need.
		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		if key := r.URL.Query().Get("play"); key != "" {
			current := &cancel
			p.mu.Lock()
			if before := p.plays[key]; before != nil {
				(*before)()
			}
			p.plays[key] = current
			p.mu.Unlock()
			defer func() {
				p.mu.Lock()
				if p.plays[key] == current {
					delete(p.plays, key)
				}
				p.mu.Unlock()
			}()
		}
		rec := p.begin(c, r)
		defer func() {
			p.mu.Lock()
			rec.Ended = time.Now().UnixMilli()
			p.mu.Unlock()
		}()
		fail := func(err error, code int) {
			p.mu.Lock()
			rec.Error = err.Error()
			p.mu.Unlock()
			http.Error(w, err.Error(), code)
		}
		// Blocks already asked for still arrive and are kept when the read
		// ends: they are on their way over the link, and cancelling them
		// would only throw them away. The session ends a minute later.
		session, end := context.WithCancel(context.WithoutCancel(ctx))
		defer time.AfterFunc(time.Minute, end)
		served := func() int64 {
			p.mu.Lock()
			defer p.mu.Unlock()
			return rec.Served
		}
		blocks := inOrder{merkledag.NewSession(session, n.DAG), served}
		start := time.Now()
		root, err := blocks.Get(ctx, c)
		p.mu.Lock()
		rec.RootMs = time.Since(start).Milliseconds()
		p.mu.Unlock()
		if err != nil {
			fail(err, 502)
			return
		}
		file, err := uio.NewDagReader(ctx, root, blocks)
		if err != nil {
			fail(err, 415)
			return
		}
		// A set type spares ServeContent reading the first block to sniff one.
		w.Header().Set("Content-Type", "application/octet-stream")
		http.ServeContent(w, r, "", time.Time{}, timedReader{file, p, rec})
	})
	// The recent reads, newest last, each waiting read with how long so far.
	mux.HandleFunc("/reads", func(w http.ResponseWriter, r *http.Request) {
		p.mu.Lock()
		out := make([]read, len(p.reads))
		for i, x := range p.reads {
			out[i] = *x
			if !x.waiting.IsZero() {
				out[i].WaitingMs = time.Since(x.waiting).Milliseconds()
			}
		}
		p.mu.Unlock()
		json.NewEncoder(w).Encode(out)
	})
	// The installations this one can be reached through.
	mux.HandleFunc("/relays", func(w http.ResponseWriter, r *http.Request) {
		ids := []string{}
		p.mu.Lock()
		for id, until := range p.slots {
			if time.Now().Before(until) {
				ids = append(ids, id.String())
			}
		}
		p.mu.Unlock()
		json.NewEncoder(w).Encode(ids)
	})
	// Kubo's relay service ends a relayed connection after 128 KB and two
	// minutes. This one has no limit, so a relayed connection is an ordinary
	// one and Bitswap uses it.
	res := relay.DefaultResources()
	res.Limit = nil
	res.BufferSize = 64 << 10
	var err error
	if p.relay, err = relay.New(n.PeerHost, relay.WithResources(res)); err != nil {
		return err
	}
	p.slots = map[peer.ID]time.Time{}
	n.PeerHost.Network().Notify(&network.NotifyBundle{
		DisconnectedF: func(net network.Network, c network.Conn) {
			if net.Connectedness(c.RemotePeer()) != network.Connected {
				p.mu.Lock()
				delete(p.slots, c.RemotePeer())
				p.mu.Unlock()
			}
		},
	})
	ctx, stop := context.WithCancel(context.Background())
	p.stop = stop
	go p.reserve(ctx, n.PeerHost)
	go p.unstick(ctx, n.PeerHost)
	listener, err := net.Listen("tcp", "127.0.0.1:"+port)
	if err != nil {
		return err
	}
	p.server = &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go p.server.Serve(listener)
	return nil
}

func (p *rt2Network) Close() error {
	if p.stop != nil {
		p.stop()
	}
	if p.relay != nil {
		p.relay.Close()
	}
	if p.server != nil {
		p.server.Close()
	}
	return nil
}
