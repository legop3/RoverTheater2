// Lab-only in-process instrumentation for Kubo v0.40.0.
// No independent identity, no new transfer engine, no public control port.
package loader

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"time"

	"github.com/ipfs/kubo/core"
	"github.com/ipfs/kubo/plugin"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/core/protocol"
	"github.com/libp2p/go-libp2p/p2p/protocol/circuitv2/client"
	"github.com/libp2p/go-libp2p/p2p/protocol/circuitv2/relay"
)

const echoProtocol = protocol.ID("/rt2/lab/echo/1")

// Instrument the same Kubo libp2p host used for Bitswap; not the production plugin.
type rt2RelayLab struct {
	repo   string
	server *http.Server
	relay  *relay.Relay
}

func init()                                               { Preload(&rt2RelayLab{}) }
func (*rt2RelayLab) Name() string                         { return "rt2-relay-lab" }
func (*rt2RelayLab) Version() string                      { return "1" }
func (p *rt2RelayLab) Init(env *plugin.Environment) error { p.repo = env.Repo; return nil }

// Install experimental relay and echo controls on a loopback listener.
func (p *rt2RelayLab) Start(n *core.IpfsNode) error {
	if os.Getenv("RT2_LAB_RELAY") != "1" {
		return nil
	}
	h := n.PeerHost
	if h == nil {
		return fmt.Errorf("relay lab requires online Kubo")
	}
	role := os.Getenv("LAB_ROLE")
	mode := "client"
	if role == "a" {
		mode = "limited"
		raw, _ := os.ReadFile(p.repo + "/lab-unlimited")
		resources := relay.DefaultResources()
		resources.Limit = &relay.RelayLimit{Duration: 10 * time.Minute, Data: 64 << 20}
		if string(raw) == "yes" {
			// Only within the isolated experiment. Unlimited per circuit is NOT a
			// production bandwidth policy; node-wide shaping/admission is pending.
			mode = "unlimited"
			resources.Limit = nil
		}
		var err error
		p.relay, err = relay.New(h, relay.WithResources(resources))
		if err != nil {
			return err
		}
	}
	// Test basic circuit transport independently from file transfer.
	h.SetStreamHandler(echoProtocol, func(s network.Stream) {
		defer s.Close()
		s.SetDeadline(time.Now().Add(30 * time.Second))
		// Echo a bounded payload, independent of Bitswap, on the same host.
		data, err := io.ReadAll(io.LimitReader(s, (1<<20)+1))
		if err != nil || len(data) > 1<<20 {
			s.Reset()
			return
		}
		if _, err = s.Write(data); err != nil {
			s.Reset()
		}
	})
	mux := http.NewServeMux()
	reply := func(w http.ResponseWriter, v any, err error) {
		w.Header().Set("Content-Type", "application/json")
		if err != nil {
			w.WriteHeader(500)
			v = map[string]string{"error": err.Error()}
		}
		json.NewEncoder(w).Encode(v)
	}
	// Report connected peer addresses and whether circuits are limited.
	mux.HandleFunc("/status", func(w http.ResponseWriter, r *http.Request) {
		type conn struct {
			Peer    string
			Remote  string
			Limited bool
		}
		conns := []conn{}
		for _, c := range h.Network().Conns() {
			conns = append(conns, conn{c.RemotePeer().String(), c.RemoteMultiaddr().String(), c.Stat().Limited})
		}
		reply(w, map[string]any{"id": h.ID().String(), "mode": mode, "connections": conns}, nil)
	})
	// Request a relay reservation using a runtime-discovered peer address.
	mux.HandleFunc("/reserve", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" {
			w.WriteHeader(405)
			return
		}
		ai, err := peer.AddrInfoFromString(r.URL.Query().Get("address"))
		if err != nil {
			reply(w, nil, err)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
		defer cancel()
		if err = h.Connect(ctx, *ai); err != nil {
			reply(w, nil, err)
			return
		}
		res, err := client.Reserve(ctx, h, *ai)
		if err != nil {
			reply(w, nil, err)
			return
		}
		h.ConnManager().Protect(ai.ID, "rt2-lab-reservation")
		reply(w, map[string]any{"id": h.ID().String(), "relay": ai.ID.String(), "expiration": res.Expiration, "addresses": res.Addrs, "limit_data": res.LimitData, "limit_duration_seconds": res.LimitDuration.Seconds()}, nil)
	})
	// Dial a direct or circuit multiaddress on Kubo's host.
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
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		defer cancel()
		err = h.Connect(network.WithAllowLimitedConn(ctx, "rt2 relay probe"), *ai)
		reply(w, map[string]bool{"connected": err == nil}, err)
	})
	// Remove an existing connection so the next test cannot silently reuse it.
	mux.HandleFunc("/disconnect", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" {
			w.WriteHeader(405)
			return
		}
		id, err := peer.Decode(r.URL.Query().Get("peer"))
		if err != nil {
			reply(w, nil, err)
			return
		}
		err = h.Network().ClosePeer(id)
		reply(w, map[string]bool{"closed": err == nil}, err)
	})
	// Send a bounded payload over the experimental stream and verify the response.
	mux.HandleFunc("/echo", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" {
			w.WriteHeader(405)
			return
		}
		id, err := peer.Decode(r.URL.Query().Get("peer"))
		if err != nil {
			reply(w, nil, err)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		defer cancel()
		s, err := h.NewStream(network.WithAllowLimitedConn(ctx, "rt2 relay probe"), id, echoProtocol)
		if err != nil {
			reply(w, nil, err)
			return
		}
		defer s.Close()
		s.SetDeadline(time.Now().Add(30 * time.Second))
		payload := make([]byte, 1<<20)
		if _, err = rand.Read(payload); err != nil {
			reply(w, nil, err)
			return
		}
		if _, err = s.Write(payload); err != nil {
			reply(w, nil, err)
			return
		}
		if err = s.CloseWrite(); err != nil {
			reply(w, nil, err)
			return
		}
		result, err := io.ReadAll(io.LimitReader(s, (1<<20)+1))
		if err == nil && !bytes.Equal(result, payload) {
			err = fmt.Errorf("echo mismatch")
		}
		reply(w, map[string]any{"bytes": len(result), "limited": s.Conn().Stat().Limited, "remote": s.Conn().RemoteMultiaddr().String()}, err)
	})
	listener, err := net.Listen("tcp", "127.0.0.1:17777")
	if err != nil {
		if p.relay != nil {
			p.relay.Close()
		}
		return err
	}
	p.server = &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go p.server.Serve(listener)
	return nil
}
func (p *rt2RelayLab) Close() error {
	if p.server != nil {
		p.server.Close()
	}
	if p.relay != nil {
		return p.relay.Close()
	}
	return nil
}
