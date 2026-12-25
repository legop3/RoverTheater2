// RoverTheater2 integration with pinned Kubo v0.40.0.
// The control API is loopback-only; media uses ordinary Bitswap.
// No relay, hole punching or reachability probes: peers dial each other
// on the LAN or at the address and port their operator gives.
package loader

import (
	"context"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/ipfs/boxo/ipld/merkledag"
	uio "github.com/ipfs/boxo/ipld/unixfs/io"
	"github.com/ipfs/go-cid"
	format "github.com/ipfs/go-ipld-format"
	"github.com/ipfs/kubo/core"
	"github.com/ipfs/kubo/plugin"
)

// Own the plugin's loopback control listener.
type rt2Network struct{ server *http.Server }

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
