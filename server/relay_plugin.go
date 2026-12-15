// RoverTheater2 integration with pinned Kubo v0.40.0.
// The control API is loopback-only; media still uses ordinary Bitswap.
package loader

import (
 "context"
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

const catalogProtocol = protocol.ID("/rovertheater2/catalog/1")
const catalogMax = 16<<20
type rt2Network struct { repo string; server *http.Server; relay *relay.Relay }
func init(){Preload(&rt2Network{})}
func (*rt2Network) Name()string{return "rovertheater2-network"}
func (*rt2Network) Version()string{return "1"}
func(p *rt2Network) Init(env *plugin.Environment)error{p.repo=env.Repo;return nil}
func(p *rt2Network) Start(n *core.IpfsNode)error{
 port:=os.Getenv("RT2_CONTROL_PORT")
 if port==""{return nil}
 h:=n.PeerHost
 if h==nil{return fmt.Errorf("online Kubo required")}
 if os.Getenv("RT2_RELAY")=="1"{
  resources:=relay.DefaultResources()
  // Bitswap ignores limited circuits. Egress rate is enforced outside
  // libp2p by the installation-wide traffic controller.
  resources.Limit=nil
  resources.MaxReservations=32
  resources.MaxCircuits=4
  resources.MaxReservationsPerIP=4
  var err error
  p.relay,err=relay.New(h,relay.WithResources(resources))
  if err!=nil{return err}
 }
 h.SetStreamHandler(catalogProtocol,func(s network.Stream){
  defer s.Close()
  s.SetDeadline(time.Now().Add(30*time.Second))
  file,err:=os.Open(p.repo+"/rt2-catalog.json")
  if err!=nil{io.WriteString(s,"[]");return}
  defer file.Close()
  stat,err:=file.Stat()
  if err!=nil||stat.Size()>catalogMax{s.Reset();return}
  if _,err=io.Copy(s,file);err!=nil{s.Reset()}
 })
 mux:=http.NewServeMux()
 reply:=func(w http.ResponseWriter,v any,err error){
  w.Header().Set("Content-Type","application/json")
  if err!=nil{w.WriteHeader(502);v=map[string]string{"error":err.Error()}}
  json.NewEncoder(w).Encode(v)
 }
 mux.HandleFunc("/status",func(w http.ResponseWriter,r *http.Request){
  type conn struct { Peer string; Remote string; Limited bool }
  conns:=[]conn{}
  for _,c:=range h.Network().Conns(){conns=append(conns,conn{c.RemotePeer().String(),c.RemoteMultiaddr().String(),c.Stat().Limited})}
  addresses:=[]string{}
  for _,a:=range h.Addrs(){addresses=append(addresses,a.String())}
  reply(w,map[string]any{"id":h.ID().String(),"relay":p.relay!=nil,"connections":conns,"addresses":addresses},nil)
 })
 mux.HandleFunc("/reserve",func(w http.ResponseWriter,r *http.Request){
  if r.Method!="POST"{w.WriteHeader(405);return}
  ai,err:=peer.AddrInfoFromString(r.URL.Query().Get("address"))
  if err!=nil{reply(w,nil,err);return}
  ctx,cancel:=context.WithTimeout(r.Context(),20*time.Second);defer cancel()
  if err=h.Connect(ctx,*ai);err!=nil{reply(w,nil,err);return}
  res,err:=client.Reserve(ctx,h,*ai)
  if err!=nil{reply(w,nil,err);return}
  h.ConnManager().Protect(ai.ID,"rt2-reservation")
  reply(w,map[string]any{"expiration":res.Expiration,"limit_data":res.LimitData},nil)
 })
 mux.HandleFunc("/dial",func(w http.ResponseWriter,r *http.Request){
  if r.Method!="POST"{w.WriteHeader(405);return}
  ai,err:=peer.AddrInfoFromString(r.URL.Query().Get("address"))
  if err!=nil{reply(w,nil,err);return}
  ctx,cancel:=context.WithTimeout(r.Context(),12*time.Second);defer cancel()
  err=h.Connect(network.WithAllowLimitedConn(ctx,"rt2 discovery"),*ai)
  reply(w,map[string]bool{"connected":err==nil},err)
 })
 mux.HandleFunc("/catalog",func(w http.ResponseWriter,r *http.Request){
  id,err:=peer.Decode(r.URL.Query().Get("peer"))
  if err!=nil{reply(w,nil,err);return}
  ctx,cancel:=context.WithTimeout(r.Context(),30*time.Second);defer cancel()
  s,err:=h.NewStream(network.WithAllowLimitedConn(ctx,"rt2 catalog"),id,catalogProtocol)
  if err!=nil{reply(w,nil,err);return}
  defer s.Close()
  s.SetDeadline(time.Now().Add(30*time.Second))
  data,err:=io.ReadAll(io.LimitReader(s,catalogMax+1))
  if err!=nil||len(data)>catalogMax||!json.Valid(data){reply(w,nil,fmt.Errorf("invalid remote catalog: %v",err));return}
  reply(w,json.RawMessage(data),nil)
 })
 listener,err:=net.Listen("tcp","127.0.0.1:"+port)
 if err!=nil{if p.relay!=nil{p.relay.Close()};return err}
 p.server=&http.Server{Handler:mux,ReadHeaderTimeout:5*time.Second}
 go p.server.Serve(listener)
 return nil
}
func(p *rt2Network) Close()error{
 if p.server!=nil{p.server.Close()}
 if p.relay!=nil{return p.relay.Close()}
 return nil
}
