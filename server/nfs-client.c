/* Unprivileged NFS operations used by the native storage adapter. */
#define _GNU_SOURCE
#include <sys/types.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <fcntl.h>
#include <stdint.h>
#include <inttypes.h>
#include <errno.h>
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <nfsc/libnfs.h>
#include <nfsc/libnfs-raw-nfs.h>
#include <openssl/evp.h>

static struct nfs_context *ctx;
static void fail(const char *why) {
    fprintf(stderr, "%s: %s\n", why, ctx ? nfs_get_error(ctx) : "invalid request");
    exit(1);
}
static void json(const char *s) {
    putchar('"');
    for (const unsigned char *p=(const unsigned char *)s; *p; p++) {
        if (*p=='"' || *p=='\\') { putchar('\\'); putchar(*p); }
        else if (*p<32) printf("\\u%04x",*p);
        else putchar(*p);
    }
    putchar('"');
}
static char *absolute(const char *s) {
    if (*s=='/') fail("Expected relative path");
    char *p=NULL;
    if (asprintf(&p,"/%s",s)<0) fail("Out of memory");
    char *copy=strdup(s), *save=NULL;
    if (!copy) fail("Out of memory");
    for(char *c=strtok_r(copy,"/",&save);c;c=strtok_r(NULL,"/",&save))
        if (!strcmp(c,".") || !strcmp(c,"..") || strchr(c,'\\')) fail("Invalid path");
    free(copy);
    return p;
}
/* Never follow symlinks in a selected directory or managed object path. */
static void parents(char *p,int create) {
    for(char *c=p+1;;c++) {
        if (*c!='/' && *c!='\0') continue;
        int end=!*c; *c='\0';
        if(p[1]) {
            struct nfs_stat_64 st;
            int r=nfs_lstat64(ctx,p,&st);
            if(r==-ENOENT && create) {
                if(nfs_mkdir2(ctx,p,0700)<0 && nfs_lstat64(ctx,p,&st)<0) fail("Create directory");
                r=nfs_lstat64(ctx,p,&st);
            }
            if(r<0 || !S_ISDIR(st.nfs_mode)) fail("Directory missing or not a real directory");
        }
        if(end)break;
        *c='/';
    }
}
static void parent_only(char *p) {
    char *slash=strrchr(p,'/');
    if(slash==p)return;
    *slash='\0';parents(p,0);*slash='/';
}
static int stat_file(char *p,struct nfs_stat_64 *st) {
    parent_only(p);
    int r=nfs_lstat64(ctx,p,st);
    if(r<0)return r;
    if(!S_ISREG(st->nfs_mode)&&!S_ISDIR(st->nfs_mode))fail("Not a regular file or directory");
    return 0;
}
static unsigned entries;
static int first=1;
static void item(const char *rel,const struct nfs_stat_64 *st) {
    if(++entries>100000)fail("Directory listing too large");
    if(!first)putchar(',');
    first=0;
    const char *name=strrchr(rel,'/');name=name?name+1:rel;
    time_t t=(time_t)st->nfs_mtime;struct tm tm;char stamp[40]="1970-01-01T00:00:00Z";
    if(gmtime_r(&t,&tm))strftime(stamp,sizeof(stamp),"%Y-%m-%dT%H:%M:%SZ",&tm);
    printf("{\"Path\":");json(rel);printf(",\"Name\":");json(name);
    printf(",\"Size\":%" PRIu64 ",\"IsDir\":%s,\"ModTime\":",st->nfs_size,S_ISDIR(st->nfs_mode)?"true":"false");
    json(stamp);
    printf(",\"Device\":\"%" PRIu64 "\",\"Inode\":\"%" PRIu64 "\",\"AllocatedBytes\":%" PRIu64 ",\"Uid\":%" PRIu64 ",\"Gid\":%" PRIu64,
        st->nfs_dev,st->nfs_ino,st->nfs_used,st->nfs_uid,st->nfs_gid);
    putchar('}');
}
static void list(const char *base,const char *rel,int recursive,int filter,int depth) {
    if(depth>64)fail("Directory nesting too deep");
    char *dir=NULL;if(asprintf(&dir,"%s%s%s",base,*rel?"/":"",rel)<0)fail("Out of memory");
    struct nfsdir *d;if(nfs_opendir(ctx,dir,&d)<0)fail("List directory");
    struct nfsdirent *e;
    while((e=nfs_readdir(ctx,d))) {
        if(!strcmp(e->name,".")||!strcmp(e->name,"..")||strchr(e->name,'/')||strchr(e->name,'\\'))continue;
        char *child=NULL,*full=NULL;
        if(asprintf(&child,"%s%s%s",rel,*rel?"/":"",e->name)<0 || asprintf(&full,"%s/%s",base,child)<0)fail("Out of memory");
        // READDIRPLUS already carries the attributes. A per-entry lstat walks the
        // whole path again, which makes large libraries slow on higher-latency links.
        struct nfs_stat_64 st={0};
        if(e->type){
            st.nfs_mode=e->type==NF3DIR?S_IFDIR:e->type==NF3REG?S_IFREG:0;
            st.nfs_size=e->size;st.nfs_mtime=e->mtime.tv_sec;st.nfs_dev=e->dev;st.nfs_ino=e->inode;st.nfs_used=e->used;st.nfs_uid=e->uid;st.nfs_gid=e->gid;
        } else if(nfs_lstat64(ctx,full,&st)<0){free(child);free(full);continue;}
        int isdir=S_ISDIR(st.nfs_mode),isfile=S_ISREG(st.nfs_mode);
        if((isdir&&filter!=1)||(isfile&&filter!=2))item(child,&st);
        if(isdir&&recursive)list(base,child,recursive,filter,depth+1);
        free(child);free(full);
    }
    nfs_closedir(ctx,d);free(dir);
}
// A folder's settings: numbered versions in the reserved namespace. Returns
// the version, or 0 for any other name.
static uint64_t settings_version(const char *name) {
    const char *prefix=".rovertheater2-folder-";size_t n=strlen(prefix),digits=0;
    if(strncmp(name,prefix,n))return 0;
    while(isdigit((unsigned char)name[n+digits]))digits++;
    if(!digits||digits>15||strcmp(name+n+digits,".json"))return 0;
    return strtoull(name+n,NULL,10);
}
static uint64_t number(const char *s) {
    char *end;errno=0;uint64_t n=strtoull(s,&end,10);
    if(errno||!*s||*end||*s=='-')fail("Invalid integer");
    return n;
}

// Publication operates on the root filehandle of a separately mounted
// selected NFS directory, never a caller-supplied nested destination path.
// The original export's lstat identity is compared after mounting it.
static void pub_identity(const struct nfs_stat_64 *st,char out[80]){
    snprintf(out,80,"%" PRIu64 ":%" PRIu64,st->nfs_dev,st->nfs_ino);
}
static void pub_root(const char *expected){
    struct nfs_stat_64 st;char id[80];
    if(nfs_lstat64(ctx,"/",&st)<0||!S_ISDIR(st.nfs_mode))fail("Publication directory unavailable");
    pub_identity(&st,id);
    if(strcmp(id,expected))fail("Contribution destination folder or export changed");
}
static int pub_token(const char *s){
    if(strlen(s)!=36)return 0;
    for(int i=0;i<36;i++){
        if(i==8||i==13||i==18||i==23){if(s[i]!='-')return 0;}
        else if(!strchr("0123456789abcdef",s[i]))return 0;
    }
    return 1;
}
static char *pending_path(const char *token) {
    char *p = NULL;
    if (!pub_token(token) || asprintf(&p, "/.rovertheater2-pending/%s", token) < 0)
        fail("Invalid pending token");
    return p;
}
static uint64_t pub_free(void) {
    struct nfs_statvfs_64 st;
    if(nfs_statvfs64(ctx,"/",&st)<0)fail("Read publication capacity");
    return (st.f_frsize?st.f_frsize:st.f_bsize)*st.f_bavail;
}
static void result(const struct nfs_stat_64 *st) {
    char id[80]; pub_identity(st,id);
    printf("{\"identity\":\"%s\",\"size\":%" PRIu64 "}\n",id,st->nfs_size);
}
static void require_identity(const struct nfs_stat_64 *st,const char *expected) {
    char id[80]; pub_identity(st,id);
    if (strcmp(id,expected)) fail("Library object changed");
}
static void check_digest(EVP_MD_CTX *hash,const char *expected) {
    unsigned char sum[32]; char hex[65];
    if (!EVP_DigestFinal_ex(hash,sum,NULL)) fail("Digest failed");
    EVP_MD_CTX_free(hash);
    for(int i=0;i<32;i++) snprintf(hex+2*i,3,"%02x",sum[i]);
    if(strcmp(hex,expected)) fail("Library checksum mismatch");
}
static EVP_MD_CTX *digest(void) {
    EVP_MD_CTX *hash=EVP_MD_CTX_new();
    if(!hash || !EVP_DigestInit_ex(hash,EVP_sha256(),NULL))fail("Digest unavailable");
    return hash;
}
static void collision(void) {
    fprintf(stderr,"Publication destination already exists\n");
    exit(17);
}
// All user-visible paths are relative to the selected subexport. Require each
// parent to be a real directory and check its identity again at publication.
static char *folder(const char *name,uint64_t existing,int create) {
    char *p=absolute(name);
    uint64_t depth=0;
    if (!*name) return p;
    for (char *c=p+1;;c++) {
        if (*c!='/' && *c) continue;
        int end=!*c; *c=0;
        struct nfs_stat_64 st;
        int r=nfs_lstat64(ctx,p,&st);
        if (r==-ENOENT && create && depth>=existing) {
            r=nfs_mkdir2(ctx,p,0755);
            if(r<0 && r!=-EEXIST) fail("Create destination folder");
            r=nfs_lstat64(ctx,p,&st);
        }
        if (r<0 || !S_ISDIR(st.nfs_mode)) fail("Destination folder unavailable");
        depth++;
        if (end) break;
        *c='/';
    }
    return p;
}
// Library moves, trash and restore, anchored like publication. Files move by
// LINK then REMOVE, because NFS RENAME replaces an existing target; LINK fails
// on an existing name. Folders cannot be linked: they move by RENAME after the
// target is found absent, so a race can at worst replace a new empty folder.
#define TRASH "/.rovertheater2-trash"
static void entry_ids(const struct nfs_stat_64 *st,char item[80],char rev[200]) {
    pub_identity(st,item);
    snprintf(rev,200,"%s:%" PRIu64 ".%" PRIu64 ":%" PRIu64 ".%" PRIu64 ":%" PRIu64,item,
        (uint64_t)st->nfs_mtime,(uint64_t)st->nfs_mtime_nsec,(uint64_t)st->nfs_ctime,(uint64_t)st->nfs_ctime_nsec,st->nfs_size);
}
static void entry_json(const struct nfs_stat_64 *st,const char *source_parent,const char *target_parent) {
    char item[80],rev[200]; entry_ids(st,item,rev);
    printf("{\"item\":\"%s\",\"revision\":\"%s\",\"directory\":%s,\"size\":%" PRIu64 ",\"mtime\":%" PRIu64,
        item,rev,S_ISDIR(st->nfs_mode)?"true":"false",st->nfs_size,(uint64_t)st->nfs_mtime*1000);
    if(source_parent)printf(",\"sourceParent\":\"%s\"",source_parent);
    if(target_parent)printf(",\"targetParent\":\"%s\"",target_parent);
    puts("}");
}
// Split a library item path into its real parent folder and a visible name.
static char *entry(const char *rel,char **parent,const char **name,char id[80]) {
    const char *slash=strrchr(rel,'/');
    *name=slash?slash+1:rel;
    if(!**name || **name=='.' || strlen(*name)>255)fail("Invalid library entry");
    char *folder_rel=strndup(rel,slash?(size_t)(slash-rel):0),*p=NULL;
    if(!folder_rel)fail("Out of memory");
    *parent=folder(folder_rel,0,0);free(folder_rel);
    struct nfs_stat_64 st;
    if(nfs_lstat64(ctx,*parent,&st)<0||!S_ISDIR(st.nfs_mode))fail("Folder unavailable");
    pub_identity(&st,id);
    if(asprintf(&p,"%s/%s",strcmp(*parent,"/")?*parent:"",*name)<0)fail("Out of memory");
    return p;
}
static char *trash_folder(int create,char id[80]) {
    struct nfs_stat_64 st;
    if(create){int r=nfs_mkdir2(ctx,TRASH,0700);if(r<0&&r!=-EEXIST)fail("Create private trash");}
    if(nfs_lstat64(ctx,TRASH,&st)<0||!S_ISDIR(st.nfs_mode)||(st.nfs_mode&0077))fail("Unsafe trash folder");
    pub_identity(&st,id);
    return strdup(TRASH);
}
static void kind(const char *directory,const struct nfs_stat_64 *st) {
    if(!S_ISREG(st->nfs_mode)&&!S_ISDIR(st->nfs_mode))fail("Select a regular file or folder");
    if(*directory && (S_ISDIR(st->nfs_mode)!=(*directory=='1')))fail("Item type changed");
}
static int taken(const char *dir,const char *name,const char *except) {
    struct nfsdir *d;struct nfsdirent *e;int found=0;
    if(nfs_opendir(ctx,*dir?dir:"/",&d)<0)fail("List destination folder");
    while((e=nfs_readdir(ctx,d)))
        if(!strcasecmp(e->name,name) && !(except && !strcmp(e->name,except)))found=1;
    nfs_closedir(ctx,d);
    return found;
}
static void verify_file(const char *p,uint64_t size,const char *expected) {
    struct nfsfh *fh;char buf[131072];EVP_MD_CTX *hash=digest();
    if(nfs_open(ctx,p,O_RDONLY|O_NOFOLLOW,&fh)<0)fail("Open source");
    for(uint64_t left=size;left;){
        int n=nfs_read(ctx,fh,left<sizeof(buf)?left:sizeof(buf),buf);
        if(n<=0||!EVP_DigestUpdate(hash,buf,n))fail("Read source");
        left-=n;
    }
    nfs_close(ctx,fh);
    unsigned char sum[32];char hex[65];
    if(!EVP_DigestFinal_ex(hash,sum,NULL))fail("Digest failed");
    EVP_MD_CTX_free(hash);
    for(int i=0;i<32;i++)snprintf(hex+2*i,3,"%02x",sum[i]);
    if(strcmp(hex,expected))fail("Source changed. Rescan before continuing.");
}
// argv: 5 action, 6 token, 7 source, 8 destination, 9 directory, then for
// relocate 10 sourceParent, 11 targetParent, 12 item, 13 revision, 14 digest.
static void relocate(int argc,char **argv,int plan) {
    if(argc!=(plan?10:15))fail("Invalid library operation");
    const char *action=argv[5],*token=argv[6],*name,*new_name;
    int restore=!strcmp(action,"restore"),trash=!strcmp(action,"trash"),move=!strcmp(action,"move");
    if(!pub_token(token)||!(restore||trash||move))fail("Invalid library operation");
    char *src_dir,*dst_dir,*src,*dst=NULL,src_id[80],dst_id[80];
    if(restore){src_dir=trash_folder(0,src_id);name=token;if(asprintf(&src,TRASH "/%s",token)<0)fail("Out of memory");}
    else src=entry(argv[7],&src_dir,&name,src_id);
    struct nfs_stat_64 st,ds;
    if(plan){
        if(nfs_lstat64(ctx,src,&st)<0)fail("Source no longer available");
        kind(argv[9],&st);
        if(move){char *d;const char *n;dst=entry(argv[8],&d,&n,dst_id);free(d);}
        entry_json(&st,src_id,move?dst_id:NULL);
        return;
    }
    if(!restore&&strcmp(src_id,argv[10]))fail("Source folder changed");
    if(trash){dst_dir=trash_folder(1,dst_id);new_name=token;if(asprintf(&dst,TRASH "/%s",token)<0)fail("Out of memory");}
    else{dst=entry(argv[8],&dst_dir,&new_name,dst_id);if(strcmp(dst_id,argv[11]))fail("Target folder changed");}
    char item[80],rev[200];
    int r=nfs_lstat64(ctx,src,&st);
    if(r==-ENOENT){
        // Retry after the move completed but before it was recorded.
        if(nfs_lstat64(ctx,dst,&ds)<0)fail("Source no longer available");
        entry_ids(&ds,item,rev);
        if(strcmp(item,argv[12]))fail("Cannot confirm the previous move. Inspect the destination.");
        entry_json(&ds,NULL,NULL);return;
    }
    if(r<0)fail("Read source");
    kind(argv[9],&st);
    entry_ids(&st,item,rev);
    if(strcmp(item,argv[12])||strcmp(rev,argv[13]))fail("Source changed. Refresh before continuing.");
    if(*argv[14]&&S_ISREG(st.nfs_mode))verify_file(src,st.nfs_size,argv[14]);
    int linked=nfs_lstat64(ctx,dst,&ds)==0&&ds.nfs_ino==st.nfs_ino&&ds.nfs_dev==st.nfs_dev;
    if(!linked){
        if(taken(dst_dir,new_name,strcmp(src_dir,dst_dir)?NULL:name))collision();
        if(S_ISREG(st.nfs_mode)){
            r=nfs_link(ctx,src,dst);
            if(r==-EEXIST)collision();
            if(r<0)fail("NFS server cannot move without replacement");
        }else{
            if(nfs_lstat64(ctx,dst,&ds)!=-ENOENT)collision();
            if(nfs_rename(ctx,src,dst)<0)fail("Move folder");
        }
    }
    if(nfs_lstat64(ctx,dst,&ds)<0||ds.nfs_ino!=st.nfs_ino||ds.nfs_dev!=st.nfs_dev)
        fail("Moved item identity changed. Inspect the destination.");
    if(S_ISREG(st.nfs_mode)&&nfs_unlink(ctx,src)<0)fail("Remove the old name");
    if(nfs_lstat64(ctx,dst,&ds)<0)fail("Read destination");
    entry_json(&ds,NULL,NULL);
}
static void publication(int argc,char **argv,const char *op) {
    if(argc<5)fail("Invalid publication request");
    pub_root(argv[4]);
    if(!strcmp(op,"library-plan")||!strcmp(op,"library-relocate")){relocate(argc,argv,!strcmp(op,"library-plan"));return;}
    if(!strcmp(op,"pub-info") && argc==5) {
        printf("{\"identity\":\"%s\",\"free\":%" PRIu64 ",\"writable\":%s}\n",
            argv[4],pub_free(),nfs_access(ctx,"/",W_OK)==0?"true":"false");
        return;
    }
    struct nfs_stat_64 st;
    if(!strcmp(op,"pub-mkdir") && argc==8) {
        const char *name=argv[7];
        if (!*name || *name=='.' || strchr(name,'/') || strchr(name,92)) fail("Invalid folder name");
        char *parent=folder(argv[5],0,0), *dest=NULL;
        if (nfs_lstat64(ctx,parent,&st)<0 || !S_ISDIR(st.nfs_mode)) fail("Parent changed");
        require_identity(&st,argv[6]);
        if (asprintf(&dest,"%s/%s",*argv[5]?parent:"",name)<0) fail("Out of memory");
        int r=nfs_mkdir2(ctx,dest,0755);
        if (r==-EEXIST) collision();
        if (r<0 || nfs_lstat64(ctx,dest,&st)<0 || !S_ISDIR(st.nfs_mode)) fail("Create library folder");
        result(&st); free(parent); free(dest); return;
    }
    if(!strcmp(op,"pending-folder") && argc==7) {
        char *p=folder(argv[5],number(argv[6]),1);
        if(nfs_lstat64(ctx,p,&st)<0||!S_ISDIR(st.nfs_mode))fail("Destination unavailable");
        result(&st); free(p); return;
    }
    if(argc<6)fail("Missing pending token");
    char *stage=pending_path(argv[5]);
    const char *dir="/.rovertheater2-pending";
    int create=!strcmp(op,"pending-create");
    if(create) {
        int r=nfs_mkdir2(ctx,dir,0700);
        if(r<0 && r!=-EEXIST)fail("Create private staging directory");
    }
    if(nfs_lstat64(ctx,dir,&st)<0 || !S_ISDIR(st.nfs_mode) || (st.nfs_mode & 0077))
        fail("Unsafe pending directory");
    struct nfsfh *fh;
    if(create) {
        int r=nfs_open2(ctx,stage,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW,0600,&fh);
        if(r<0 && r!=-EEXIST)fail("Create pending file");
        if(r==0 && nfs_close(ctx,fh)<0)fail("Close pending file");
    }
    int r=nfs_lstat64(ctx,stage,&st);
    int clean=!strcmp(op,"pending-clean");
    if(r==-ENOENT && clean){puts("{}");free(stage);return;}
    if(r<0 || !S_ISREG(st.nfs_mode) || (st.nfs_mode&0077))fail("Invalid pending file");
    if(create) {
        if(st.nfs_nlink!=1 || st.nfs_size)fail("Pending token already in use");
        result(&st); free(stage); return;
    }
    if(argc<7)fail("Missing pending identity");
    require_identity(&st,argv[6]);
    if(clean) {
        if(nfs_unlink(ctx,stage)<0)fail("Remove pending file");
        puts("{}");free(stage);return;
    }
    int append=!strcmp(op,"pending-append");
    if(nfs_open(ctx,stage,(append?O_RDWR:O_RDONLY)|O_NOFOLLOW,&fh)<0 ||
       nfs_fstat64(ctx,fh,&st)<0 || !S_ISREG(st.nfs_mode))fail("Open pending file");
    require_identity(&st,argv[6]);
    if(append && argc==12) {
        uint64_t offset=number(argv[7]),length=number(argv[8]),total=number(argv[9]);
        uint64_t minimum=number(argv[10]),available=pub_free(),pos;
        if(!length || length>8388608 || st.nfs_nlink!=1 || offset>st.nfs_size ||
           st.nfs_size>total || length>total-offset || available<minimum || length>available-minimum)
            fail("Invalid chunk or insufficient space");
        unsigned char *buf=malloc(length);
        if(!buf || fread(buf,1,length,stdin)!=length || fgetc(stdin)!=EOF || ferror(stdin))
            fail("Incomplete chunk");
        EVP_MD_CTX *hash=digest();
        if(!EVP_DigestUpdate(hash,buf,length))fail("Digest failed");
        check_digest(hash,argv[11]);
        if(nfs_ftruncate(ctx,fh,offset)<0 || nfs_lseek(ctx,fh,offset,SEEK_SET,&pos)<0)
            fail("Restore pending offset");
        // 128 KiB per call like every other transfer here: libnfs queues one
        // call's requests at once, and on a slow link the last of an 8 MiB
        // burst outlive their timeout ("Command was cancelled").
        for(uint64_t off=0;off<length;) {
            int n=nfs_write(ctx,fh,length-off<131072?length-off:131072,buf+off);
            if(n<=0)fail("Write pending file");
            off+=n;
        }
        free(buf);
        if(nfs_fsync(ctx,fh)<0 || nfs_fstat64(ctx,fh,&st)<0 || st.nfs_size!=offset+length)
            fail("Commit pending chunk");
        result(&st);
    } else if(!strcmp(op,"pending-read") && argc==10) {
        uint64_t offset=number(argv[8]),remaining=number(argv[9]),pos;
        if(st.nfs_size!=number(argv[7]) || offset>st.nfs_size || remaining>st.nfs_size-offset ||
           nfs_lseek(ctx,fh,offset,SEEK_SET,&pos)<0) fail("Invalid pending file range");
        char buf[131072];
        while(remaining) {
            int n=nfs_read(ctx,fh,remaining<sizeof(buf)?remaining:sizeof(buf),buf);
            if(n<=0||fwrite(buf,1,n,stdout)!=(size_t)n) fail("Read pending bytes");
            remaining-=n;
        }
    } else if(!strcmp(op,"pending-stat") && argc==7) {
        result(&st);
    } else if(!strcmp(op,"pending-publish") && argc==12) {
        const char *name=argv[8];
        uint64_t version=settings_version(name);
        if(!*name || (*name=='.' && !version) || strchr(name,'/') || strchr(name,'\\') || strlen(name)>255)
            fail("Invalid publication name");
        uint64_t remaining=number(argv[10]);
        if(st.nfs_size!=remaining)fail("Pending file size changed");
        EVP_MD_CTX *hash=digest();
        char buf[131072];
        while(remaining) {
            int n=nfs_read(ctx,fh,remaining<sizeof(buf)?remaining:sizeof(buf),buf);
            if(n<=0 || !EVP_DigestUpdate(hash,buf,n))fail("Verify pending file");
            remaining-=n;
        }
        check_digest(hash,argv[11]);
        char *parent=folder(argv[7],0,0), *dest=NULL;
        struct nfs_stat_64 ds;
        if(nfs_lstat64(ctx,parent,&ds)<0||!S_ISDIR(ds.nfs_mode))fail("Publication folder changed");
        require_identity(&ds,argv[9]);
        if(asprintf(&dest,"%s/%s",*argv[7]?parent:"",name)<0)fail("Out of memory");
        struct nfsdir *entries;
        if(nfs_opendir(ctx,parent,&entries)<0)fail("List publication folder");
        struct nfsdirent *entry;
        while((entry=nfs_readdir(ctx,entries)))
            if(!strcasecmp(entry->name,name) && strcmp(entry->name,name)) collision();
        nfs_closedir(ctx,entries);
        if(nfs_lstat64(ctx,stage,&ds)<0)fail("Staging disappeared");
        require_identity(&ds,argv[6]);
        r=nfs_link(ctx,stage,dest);
        if(r<0 && r!=-EEXIST)fail("NFS server cannot publish without replacement");
        if(nfs_lstat64(ctx,dest,&ds)<0 || !S_ISREG(ds.nfs_mode) ||
            ds.nfs_ino!=st.nfs_ino || ds.nfs_dev!=st.nfs_dev)collision();
        if(version) {
            // A new settings version replaces the older ones.
            if(nfs_opendir(ctx,parent,&entries)<0)fail("List publication folder");
            while((entry=nfs_readdir(ctx,entries))) {
                uint64_t old=settings_version(entry->name);char *path=NULL;
                if(!old||old>=version)continue;
                if(asprintf(&path,"%s/%s",*argv[7]?parent:"",entry->name)<0)fail("Out of memory");
                if(nfs_unlink(ctx,path)<0)fail("Remove older folder settings");
                free(path);
            }
            nfs_closedir(ctx,entries);
        }
        result(&ds);
        free(parent);free(dest);
    } else fail("Unknown pending operation");
    if(nfs_close(ctx,fh)<0 || fflush(stdout))fail("Close pending file");
    free(stage);
}
int main(int argc,char **argv) {
    if(argc<4)fail("Usage: rt2-nfs URL operation path");
    ctx=nfs_init_context();if(!ctx)fail("Initialize NFS");
    nfs_set_timeout(ctx,10000);nfs_set_autoreconnect(ctx,0);nfs_set_dircache(ctx,0);
    struct nfs_url *u=nfs_parse_url_dir(ctx,argv[1]);
    if(!u||nfs_mount(ctx,u->server,u->path)<0)fail("Connect to NFS export");
    char *p=absolute(argv[3]);const char *op=argv[2];
    if(!strncmp(op,"pub-",4) || !strncmp(op,"pending-",8) || !strncmp(op,"library-",8)){if(strcmp(p,"/"))fail("Publication must be anchored at selected directory");publication(argc,argv,op);}
    else if(!strcmp(op,"mkdir"))parents(p,1);
    else if(!strcmp(op,"list")&&argc==6) {
        parents(p,0);putchar('[');list(p,"",atoi(argv[4]),atoi(argv[5]),0);puts("]");
    } else if(!strcmp(op,"stat")) {
        struct nfs_stat_64 st;
        int r=stat_file(p,&st);if(r==-ENOENT){fprintf(stderr,"File not found\n");return 1;}if(r<0)fail("Stat file");
        item(argv[3],&st);putchar('\n');
    } else if(!strcmp(op,"about")) {
        parents(p,0);struct nfs_statvfs_64 st;if(nfs_statvfs64(ctx,p,&st)<0)fail("Read capacity");
        uint64_t unit=st.f_frsize?st.f_frsize:st.f_bsize;
        printf("{\"total\":%" PRIu64 ",\"free\":%" PRIu64 "}\n",unit*st.f_blocks,unit*st.f_bavail);
    } else if(!strcmp(op,"rename")&&argc==5) {
        char *q=absolute(argv[4]);struct nfs_stat_64 st;
        if(stat_file(p,&st)<0||!S_ISREG(st.nfs_mode))fail("Rename source");
        parent_only(q);if(nfs_lstat64(ctx,q,&st)!=-ENOENT)fail("Destination already exists or unavailable");
        if(nfs_rename(ctx,p,q)<0)fail("Rename object");
        free(q);
    } else if(!strcmp(op,"delete")) {
        struct nfs_stat_64 st;if(stat_file(p,&st)<0||!S_ISREG(st.nfs_mode))fail("Delete file");
        if(nfs_unlink(ctx,p)<0)fail("Delete file");
    } else if(!strcmp(op,"read")&&argc==6) {
        struct nfs_stat_64 st;
        if(stat_file(p,&st)<0||!S_ISREG(st.nfs_mode))fail("Open media");
        uint64_t offset=number(argv[4]),remaining=!strcmp(argv[5],"all")?UINT64_MAX:number(argv[5]),pos;
        struct nfsfh *fh;if(nfs_open(ctx,p,O_RDONLY,&fh)<0||nfs_lseek(ctx,fh,offset,SEEK_SET,&pos)<0)fail("Open media");
        char buf[131072];
        while(remaining) {
            int n=nfs_read(ctx,fh,remaining<sizeof(buf)?remaining:sizeof(buf),buf);
            if(n<0)fail("Read media");
            if(!n)break;
            if(fwrite(buf,1,n,stdout)!=(size_t)n)fail("Write media stream");
            remaining-=n;
        }
        if(nfs_close(ctx,fh)<0||fflush(stdout))fail("Close media");
    } else if(!strcmp(op,"write")&&argc==5) {
        parent_only(p);uint64_t remain=number(argv[4]);struct nfsfh *fh;
        if(nfs_open2(ctx,p,O_WRONLY|O_CREAT|O_EXCL,0600,&fh)<0)fail("Create object");
        char buf[131072];size_t n;
        while((n=fread(buf,1,sizeof(buf),stdin))) {
            if(n>remain)fail("Object exceeds declared size");
            for(size_t off=0;off<n;){int w=nfs_write(ctx,fh,n-off,buf+off);if(w<=0)fail("Write object");off+=w;}
            remain-=n;
        }
        if(ferror(stdin)||remain||nfs_fsync(ctx,fh)<0||nfs_close(ctx,fh)<0)fail("Incomplete object");
    } else fail("Unsupported operation");
    free(p);nfs_destroy_url(u);nfs_destroy_context(ctx);return 0;
}
