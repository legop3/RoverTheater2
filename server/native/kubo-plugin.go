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
	"errors"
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
	"github.com/libp2p/go-libp2p/core/host"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/p2p/protocol/circuitv2/client"
	"github.com/libp2p/go-libp2p/p2p/protocol/circuitv2/proto"
	"github.com/libp2p/go-libp2p/p2p/protocol/circuitv2/relay"
	ma "github.com/multiformats/go-multiaddr"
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
}

// One HTTP read of a file by mpv: how long the first block took, the time
// spent waiting inside reads (the blocks playback waited for), and, while a
// read waits, where in the file and since when. Times are Unix milliseconds.
type read struct {
	ID        int64  `json:"id"`
	CID       string `json:"cid"`
	Range     string `json:"range"`
	Started   int64  `json:"started"`
	Ended     int64  `json:"ended"`
	RootMs    int64  `json:"rootMs"`
	Offset    int64  `json:"offset"`
	Served    int64  `json:"served"`
	WaitMs    int64  `json:"waitMs"`
	MaxWaitMs int64  `json:"maxWaitMs"`
	// Reads that waited more than a second.
	Slow      int    `json:"slow"`
	WaitingMs int64  `json:"waitingMs"`
	Error     string `json:"error,omitempty"`
	waiting   time.Time
}

// The file's reader, timed for its read record.
type timedReader struct {
	uio.DagReader
	p *rt2Network
	r *read
}

func (t timedReader) Read(b []byte) (int, error) {
	start := time.Now()
	t.p.mu.Lock()
	t.r.waiting = start
	t.p.mu.Unlock()
	n, err := t.DagReader.Read(b)
	ms := time.Since(start).Milliseconds()
	t.p.mu.Lock()
	t.r.waiting = time.Time{}
	t.r.Served += int64(n)
	t.r.Offset += int64(n)
	t.r.WaitMs += ms
	if ms > t.r.MaxWaitMs {
		t.r.MaxWaitMs = ms
	}
	if ms > 1000 {
		t.r.Slow++
	}
	// mpv closing a read it no longer needs is not a failure.
	if err != nil && err != io.EOF && !errors.Is(err, context.Canceled) {
		t.r.Error = err.Error()
	}
	t.p.mu.Unlock()
	return n, err
}

func (t timedReader) Seek(offset int64, whence int) (int64, error) {
	at, err := t.DagReader.Seek(offset, whence)
	if err == nil {
		t.p.mu.Lock()
		t.r.Offset = at
		t.p.mu.Unlock()
	}
	return at, err
}

// Record a read; the last 64 are kept.
func (p *rt2Network) begin(c cid.Cid, r *http.Request) *read {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.readID++
	x := &read{ID: p.readID, CID: c.String(), Range: r.Header.Get("Range"), Started: time.Now().UnixMilli()}
	p.reads = append(p.reads, x)
	if len(p.reads) > 64 {
		p.reads = p.reads[len(p.reads)-64:]
	}
	return x
}

// Blocks for one reader, delivered in order with a few requested ahead.
// Kubo's own reader asks for ten blocks in one request, and over a slow
// uplink Bitswap interleaves them, so the block a read or a seek needs came
// last: a first frame took 30 s at 1 Mbps, against 3 s in order. One block
// at a time costs a round trip per block: 256 KB per 2 s on a distant link.
// Each block ahead is its own request, made in reading order once the
// first block has arrived, so the first frame waits for nothing else.
type inOrder struct{ format.NodeGetter }

const ahead = 4

func (g inOrder) GetMany(ctx context.Context, cids []cid.Cid) <-chan *format.NodeOption {
	out := make(chan *format.NodeOption, len(cids))
	go func() {
		defer close(out)
		fetched := make([]chan *format.NodeOption, len(cids))
		next := 0
		request := func(upto int) {
			for ; next <= upto && next < len(cids); next++ {
				ch := make(chan *format.NodeOption, 1)
				fetched[next] = ch
				c := cids[next]
				go func() {
					n, err := g.Get(ctx, c)
					ch <- &format.NodeOption{Node: n, Err: err}
				}()
			}
		}
		request(0)
		for i := range cids {
			var o *format.NodeOption
			select {
			case o = <-fetched[i]:
			case <-ctx.Done():
				return
			}
			out <- o
			if o.Err != nil {
				return
			}
			request(i + ahead)
		}
	}()
	return out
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
	mux := http.NewServeMux()
	// A file by CID with byte ranges, for mpv: from blocks here, or fetched
	// from connected installations as it is read.
	mux.HandleFunc("/media/", func(w http.ResponseWriter, r *http.Request) {
		c, err := cid.Decode(strings.TrimPrefix(r.URL.Path, "/media/"))
		if err != nil {
			http.Error(w, "invalid CID", 400)
			return
		}
		ctx := r.Context()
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
		blocks := inOrder{merkledag.NewSession(ctx, n.DAG)}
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
	listener, err := net.Listen("tcp", "127.0.0.1:"+port)
	if err != nil {
		return err
	}
	p.server = &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go p.server.Serve(listener)
	return nil
}

// Keep a relay slot on every installation connected directly, renewed
// before it expires.
func (p *rt2Network) reserve(ctx context.Context, h host.Host) {
	for {
		for _, id := range h.Network().Peers() {
			p.mu.Lock()
			until := p.slots[id]
			p.mu.Unlock()
			if time.Until(until) > 10*time.Minute || !direct(h, id) {
				continue
			}
			if hop, _ := h.Peerstore().SupportsProtocols(id, proto.ProtoIDv2Hop); len(hop) == 0 {
				continue
			}
			rctx, done := context.WithTimeout(ctx, 15*time.Second)
			r, err := client.Reserve(rctx, h, peer.AddrInfo{ID: id})
			done()
			p.mu.Lock()
			if err == nil {
				p.slots[id] = r.Expiration
			} else {
				delete(p.slots, id)
			}
			p.mu.Unlock()
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(20 * time.Second):
		}
	}
}

// Whether a peer is connected other than through a relay.
func direct(h host.Host, id peer.ID) bool {
	for _, c := range h.Network().ConnsToPeer(id) {
		if _, err := c.RemoteMultiaddr().ValueForProtocol(ma.P_CIRCUIT); err != nil {
			return true
		}
	}
	return false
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
