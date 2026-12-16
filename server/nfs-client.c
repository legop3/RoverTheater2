/* Unprivileged NFS operations used by the native storage adapter. */
#define _GNU_SOURCE
#include <sys/types.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <fcntl.h>
#include <stdint.h>
#include <inttypes.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <nfsc/libnfs.h>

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
    if(!first)putchar(',');first=0;
    const char *name=strrchr(rel,'/');name=name?name+1:rel;
    time_t t=(time_t)st->nfs_mtime;struct tm tm;char stamp[40]="1970-01-01T00:00:00Z";
    if(gmtime_r(&t,&tm))strftime(stamp,sizeof(stamp),"%Y-%m-%dT%H:%M:%SZ",&tm);
    printf("{\"Path\":");json(rel);printf(",\"Name\":");json(name);
    printf(",\"Size\":%" PRIu64 ",\"IsDir\":%s,\"ModTime\":",st->nfs_size,S_ISDIR(st->nfs_mode)?"true":"false");
    json(stamp);putchar('}');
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
        struct nfs_stat_64 st;
        if(nfs_lstat64(ctx,full,&st)<0){free(child);free(full);continue;}
        int isdir=S_ISDIR(st.nfs_mode),isfile=S_ISREG(st.nfs_mode);
        if((isdir&&filter!=1)||(isfile&&filter!=2))item(child,&st);
        if(isdir&&recursive)list(base,child,recursive,filter,depth+1);
        free(child);free(full);
    }
    nfs_closedir(ctx,d);free(dir);
}
static uint64_t number(const char *s) {
    char *end;errno=0;uint64_t n=strtoull(s,&end,10);
    if(errno||!*s||*end||*s=='-')fail("Invalid integer");
    return n;
}
int main(int argc,char **argv) {
    if(argc<4)fail("Usage: rt2-nfs URL operation path");
    ctx=nfs_init_context();if(!ctx)fail("Initialize NFS");
    nfs_set_timeout(ctx,10000);nfs_set_autoreconnect(ctx,0);nfs_set_dircache(ctx,0);
    struct nfs_url *u=nfs_parse_url_dir(ctx,argv[1]);
    if(!u||nfs_mount(ctx,u->server,u->path)<0)fail("Connect to NFS export");
    char *p=absolute(argv[3]);const char *op=argv[2];
    if(!strcmp(op,"mkdir"))parents(p,1);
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
            if(n<0)fail("Read media");if(!n)break;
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
