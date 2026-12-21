// RoverTheater2 integration with pinned Kubo v0.40.0.
// The control API is loopback-only; media still uses ordinary Bitswap.
// No relay, hole punching or reachability probes: peers dial each other
// on the LAN or at the address and port their operator gives.
package loader

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"time"

	"github.com/ipfs/kubo/core"
	"github.com/ipfs/kubo/plugin"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/core/protocol"
)

const catalogProtocol = protocol.ID("/rovertheater2/catalog/5")
const catalogMax = 16 << 20
const libraryProtocol = protocol.ID("/rovertheater2/library/5")
const sourceProtocol = protocol.ID("/rovertheater2/source/6")

var sourceID = regexp.MustCompile("^[a-f0-9]{64}$")

// Own the plugin's repository path and loopback control listener.
type rt2Network struct {
	repo   string
	server *http.Server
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
	// Serve the bounded pinned-copy snapshot written atomically by Node.
	h.SetStreamHandler(catalogProtocol, func(s network.Stream) {
		defer s.Close()
		s.SetDeadline(time.Now().Add(30 * time.Second))
		file, err := os.Open(p.repo + "/rt2-catalog.json")
		if err != nil {
			io.WriteString(s, `{"version":5,"items":[]}`)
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
	// Serve the separate live-original and stream-alias catalog.
	h.SetStreamHandler(libraryProtocol, func(s network.Stream) {
		defer s.Close()
		s.SetDeadline(time.Now().Add(30 * time.Second))
		f, err := os.Open(p.repo + "/rt2-library.json")
		if err != nil {
			io.WriteString(s, "{\"version\":5,\"sources\":[],\"streams\":[]}")
			return
		}
		defer f.Close()
		stat, err := f.Stat()
		if err != nil || stat.Size() > catalogMax {
			s.Reset()
			return
		}
		if _, err = io.Copy(s, f); err != nil {
			s.Reset()
		}
	})
	// Forward an opaque source-ID request to the Node original-file service over loopback.
	h.SetStreamHandler(sourceProtocol, func(s network.Stream) {
		defer s.Close()
		s.SetReadDeadline(time.Now().Add(10 * time.Second))
		id := make([]byte, 64)
		var offset uint64
		if _, err := io.ReadFull(s, id); err != nil || !sourceID.Match(id) ||
			binary.Read(s, binary.BigEndian, &offset) != nil || offset >= 1e13 {
			s.Reset()
			return
		}
		s.SetDeadline(time.Now().Add(24 * time.Hour))
		ctx, cancel := context.WithTimeout(context.Background(), 24*time.Hour)
		defer cancel()
		// A requester reset must also cancel a stalled local source read.
		go func() {
			var extra [1]byte
			_, _ = s.Read(extra[:])
			cancel()
		}()
		req, _ := http.NewRequestWithContext(ctx, "GET", "http://127.0.0.1:17881/"+string(id), nil)
		expectedStatus := http.StatusOK
		if offset > 0 {
			req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
			expectedStatus = http.StatusPartialContent
		}
		resp, err := http.DefaultClient.Do(req)
		var length uint64
		if err == nil {
			defer resp.Body.Close()
			if resp.StatusCode == expectedStatus && resp.ContentLength > 0 && resp.ContentLength <= 1e13 {
				length = uint64(resp.ContentLength)
			}
		}
		if err := binary.Write(s, binary.BigEndian, length); err != nil || length == 0 {
			return
		}
		if _, err = io.CopyN(s, resp.Body, int64(length)); err != nil {
			s.Reset()
		}
	})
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
	// Open an original-source stream on an already connected peer and forward bounded response metadata and bytes.
	mux.HandleFunc("/source", func(w http.ResponseWriter, r *http.Request) {
		id, err := peer.Decode(r.URL.Query().Get("peer"))
		key := r.URL.Query().Get("id")
		var offset uint64
		if raw := r.URL.Query().Get("offset"); raw != "" && err == nil {
			offset, err = strconv.ParseUint(raw, 10, 64)
		}
		if err != nil || offset >= 1e13 || !sourceID.MatchString(key) {
			http.Error(w, "Invalid source", 400)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 24*time.Hour)
		defer cancel()
		s, err := h.NewStream(ctx, id, sourceProtocol)
		if err != nil {
			http.Error(w, "Original offline", 502)
			return
		}
		defer s.Reset()
		stop := context.AfterFunc(ctx, func() { _ = s.Reset() })
		defer stop()
		s.SetDeadline(time.Now().Add(24 * time.Hour))
		if _, err = io.WriteString(s, key); err != nil || binary.Write(s, binary.BigEndian, offset) != nil {
			http.Error(w, "Original request failed", 502)
			return
		}
		var length uint64
		if err = binary.Read(s, binary.BigEndian, &length); err != nil || length == 0 || length > 1e13 {
			http.Error(w, "Original unavailable", 502)
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Length", fmt.Sprint(length))
		w.WriteHeader(200)
		io.CopyN(w, s, int64(length))
	})
	catalogHandler := func(proto protocol.ID) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			id, err := peer.Decode(r.URL.Query().Get("peer"))
			if err != nil {
				reply(w, nil, err)
				return
			}
			ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
			defer cancel()
			s, err := h.NewStream(ctx, id, proto)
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
		}
	}
	// Expose the two remote catalog protocols through the same private control interface.
	mux.HandleFunc("/catalog", catalogHandler(catalogProtocol))
	mux.HandleFunc("/library", catalogHandler(libraryProtocol))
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
