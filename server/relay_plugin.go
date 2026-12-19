// RoverTheater2 integration with pinned Kubo v0.40.0.
// The control API is loopback-only; media still uses ordinary Bitswap.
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
	"strings"
	"sync"
	"sync/atomic"
	"time"

	libp2p "github.com/libp2p/go-libp2p"

	"github.com/ipfs/kubo/core"
	"github.com/ipfs/kubo/plugin"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/core/protocol"
	"github.com/libp2p/go-libp2p/p2p/protocol/circuitv2/client"
	pbv2 "github.com/libp2p/go-libp2p/p2p/protocol/circuitv2/pb"
	"github.com/libp2p/go-libp2p/p2p/protocol/circuitv2/relay"
)

const probeProtocol = protocol.ID("/rovertheater2/reachability/1")

// One inbound reachability observation: the independent dialer's public source, our advertised target and observation time.
type probeObservation struct {
	Source string
	Target string
	At     int64
}

// Reject addresses that cannot represent an independent public IPv4 connection.
func publicProbeIP(ip net.IP) bool {
	if ip == nil || ip.To4() == nil || !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return false
	}
	a := ip.To4()
	return a[0] != 0 && !(a[0] == 100 && a[1] >= 64 && a[1] <= 127) && !(a[0] == 192 && a[1] == 0 && (a[2] == 0 || a[2] == 2)) && !(a[0] == 192 && a[1] == 88 && a[2] == 99) && !(a[0] == 198 && (a[1] == 18 || a[1] == 19 || a[1] == 51 && a[2] == 100)) && !(a[0] == 203 && a[1] == 0 && a[2] == 113)
}

var probeAddress = regexp.MustCompile("^/ip4/([0-9.]+)/(tcp/400[1-8]|udp/400[1-8]/quic-v1)/p2p/[^/]+$")

const catalogProtocol = protocol.ID("/rovertheater2/catalog/5")
const catalogMax = 16 << 20
const libraryProtocol = protocol.ID("/rovertheater2/library/5")
const sourceProtocol = protocol.ID("/rovertheater2/source/6")

var sourceID = regexp.MustCompile("^[a-f0-9]{64}$")

// Count actual forwarded payload in both directions for this daemon lifetime.
type circuitLoad struct {
	bytes  atomic.Uint64
	opened atomic.Uint64
	active atomic.Int64
}

func (m *circuitLoad) ConnectionOpened() {
	m.opened.Add(1)
	m.active.Add(1)
}
func (m *circuitLoad) ConnectionClosed(time.Duration)   { m.active.Add(-1) }
func (m *circuitLoad) BytesTransferred(n int)          { m.bytes.Add(uint64(n)) }
func (*circuitLoad) RelayStatus(bool)                  {}
func (*circuitLoad) ConnectionRequestHandled(pbv2.Status) {}
func (*circuitLoad) ReservationAllowed(bool)           {}
func (*circuitLoad) ReservationClosed(int)             {}
func (*circuitLoad) ReservationRequestHandled(pbv2.Status) {}

// Own the plugin's repository path, loopback control listener and optional circuit relay.
type rt2Network struct {
	repo   string
	server *http.Server
	relay  *relay.Relay
	load   circuitLoad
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
	if os.Getenv("RT2_RELAY") == "1" {
		resources := relay.DefaultResources()
		// Bitswap ignores limited circuits. Egress rate is enforced outside
		// libp2p by the installation-wide traffic controller.
		resources.Limit = nil
		// Several installations can share a household NAT. Bound each peer
		// separately while allowing a 20-installation room to connect.
		resources.MaxReservations = 32
		resources.MaxCircuits = 20
		resources.MaxReservationsPerIP = 12
		var err error
		p.relay, err = relay.New(h, relay.WithResources(resources), relay.WithMetricsTracer(&p.load))
		if err != nil {
			return err
		}
	}
	var probeMu sync.Mutex
	observations := map[string]probeObservation{}
	probeSlot := make(chan struct{}, 1)
	// Receive a bounded reachability probe and record only direct, public inbound connections.
	h.SetStreamHandler(probeProtocol, func(s network.Stream) {
		defer s.Close()
		s.SetDeadline(time.Now().Add(5 * time.Second))
		c := s.Conn()
		if c.Stat().Direction != network.DirInbound || c.Stat().Limited {
			return
		}
		remote := strings.Split(c.RemoteMultiaddr().String(), "/")
		local := strings.Split(c.LocalMultiaddr().String(), "/")
		if len(remote) < 5 || remote[1] != "ip4" || !publicProbeIP(net.ParseIP(remote[2])) || len(local) < 5 || local[1] != "ip4" {
			return
		}
		transport := ""
		if local[3] == "tcp" {
			transport = "TCP"
		} else if local[3] == "udp" && len(local) > 5 && local[5] == "quic-v1" {
			transport = "UDP"
		}
		if transport == "" {
			return
		}
		raw := make([]byte, 4)
		if _, err := io.ReadFull(s, raw); err != nil {
			return
		}
		target := net.IP(raw)
		if !publicProbeIP(target) || target.String() == remote[2] {
			return
		}
		probeMu.Lock()
		observations[transport] = probeObservation{Source: remote[2], Target: target.String(), At: time.Now().UnixMilli()}
		probeMu.Unlock()
		io.WriteString(s, "ok")
	})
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
	// Expose actual peer connections, relay state and recent reachability evidence to the local controller.
	mux.HandleFunc("/status", func(w http.ResponseWriter, r *http.Request) {
		type conn struct {
			ID      string
			Peer    string
			Remote  string
			Limited bool
		}
		conns := []conn{}
		for _, c := range h.Network().Conns() {
			conns = append(conns, conn{c.ID(), c.RemotePeer().String(), c.RemoteMultiaddr().String(), c.Stat().Limited})
		}
		addresses := []string{}
		for _, a := range h.Addrs() {
			addresses = append(addresses, a.String())
		}
		probeMu.Lock()
		observed := map[string]probeObservation{}
		for k, v := range observations {
			observed[k] = v
		}
		probeMu.Unlock()
		reply(w, map[string]any{"id": h.ID().String(), "relay": p.relay != nil,
			"relayLoad": map[string]any{"bytes": p.load.bytes.Load(), "opened": p.load.opened.Load(), "active": p.load.active.Load()},
			 "connections": conns, "addresses": addresses, "reachability": observed}, nil)
	})
	// Independently dial an advertised endpoint, using a fresh libp2p identity rather than an existing session.
	mux.HandleFunc("/probe", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" {
			w.WriteHeader(405)
			return
		}
		address := r.URL.Query().Get("address")
		match := probeAddress.FindStringSubmatch(address)
		if match == nil || !publicProbeIP(net.ParseIP(match[1])) {
			http.Error(w, "Invalid public peer address", 400)
			return
		}
		ai, err := peer.AddrInfoFromString(address)
		if err != nil || ai.ID == h.ID() {
			http.Error(w, "Invalid probe peer", 400)
			return
		}
		select {
		case probeSlot <- struct{}{}:
			defer func() { <-probeSlot }()
		default:
			http.Error(w, "Probe busy", 429)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
		defer cancel()
		// A fresh identity and no listeners or relay means this cannot reuse a
		// connection or perform a coordinated hole punch. Only the exact advertised
		// public endpoint is dialed; the libp2p handshake verifies the target ID.
		dialer, err := libp2p.New(libp2p.NoListenAddrs, libp2p.DisableRelay())
		if err != nil {
			reply(w, nil, err)
			return
		}
		defer dialer.Close()
		if err = dialer.Connect(ctx, *ai); err != nil {
			reply(w, nil, err)
			return
		}
		stream, err := dialer.NewStream(ctx, ai.ID, probeProtocol)
		if err != nil {
			reply(w, nil, err)
			return
		}
		defer stream.Close()
		stream.SetDeadline(time.Now().Add(5 * time.Second))
		if _, err = stream.Write(net.ParseIP(match[1]).To4()); err != nil {
			reply(w, nil, err)
			return
		}
		raw := make([]byte, 2)
		if _, err = io.ReadFull(stream, raw); err != nil || string(raw) != "ok" {
			reply(w, nil, fmt.Errorf("probe not acknowledged"))
			return
		}
		reply(w, map[string]bool{"reachable": true}, nil)
	})
	// Ask an explicitly discovered reachable peer for a circuit-relay reservation.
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
		ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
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
		h.ConnManager().Protect(ai.ID, "rt2-reservation")
		sessions := []string{}
		for _, c := range h.Network().ConnsToPeer(ai.ID) {
			sessions = append(sessions, c.ID())
		}
		reply(w, map[string]any{"expiration": res.Expiration, "sessions": sessions}, nil)
	})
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
		err = h.Connect(network.WithAllowLimitedConn(ctx, "rt2 discovery"), *ai)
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
		s, err := h.NewStream(network.WithAllowLimitedConn(ctx, "rt2 original"), id, sourceProtocol)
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
			s, err := h.NewStream(network.WithAllowLimitedConn(ctx, "rt2 catalog"), id, proto)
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
		if p.relay != nil {
			p.relay.Close()
		}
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
	if p.relay != nil {
		return p.relay.Close()
	}
	return nil
}
