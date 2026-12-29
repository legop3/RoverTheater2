// Blocks fetched in reading order with a few ahead.
package loader

import (
	"context"

	"github.com/ipfs/go-cid"
	format "github.com/ipfs/go-ipld-format"
)

// Blocks for one reader, delivered in order with a few requested ahead.
// Kubo's own reader asks for ten blocks in one request, and over a slow
// uplink Bitswap interleaves them, so the block a read or a seek needs came
// last: a first frame took 30 s at 1 Mbps, against 3 s in order. One block
// at a time costs a round trip per block: 256 KB per 2 s on a distant link.
// Each block ahead is its own request, made in reading order once the
// first block has arrived, so the first frame waits for nothing else. A read
// asks for blocks ahead only once it has served more than one block: mpv
// opening a file reads a little of its start, then its end, and the end's
// block came after the four asked for ahead. A read that ends asks for no
// more, and the blocks it asked for still arrive.
type inOrder struct {
	format.NodeGetter
	// The bytes the read has served so far.
	served func() int64
}

const ahead = 4

// Kubo's default block size.
const block = 256 << 10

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
					// Received even if the read ends first (see the handler).
					n, err := g.Get(context.WithoutCancel(ctx), c)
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
			if o.Err != nil || ctx.Err() != nil {
				return
			}
			if g.served() > block {
				request(i + ahead)
			} else {
				request(i + 1)
			}
		}
	}()
	return out
}
