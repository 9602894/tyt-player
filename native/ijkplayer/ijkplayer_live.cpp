// tyt万能播放器 ijkplayer 内核 (Windows).
// Honest nature: ijkplayer has NO official Windows kernel (official
// builds are Android/iOS; the Ku9 .so cannot run on Windows x64).
// This is the in-process libav pipeline proven in winbox-pro4,
// run as the single ijkplayer profile: FFmpeg/libav demux,
// D3D11VA hardware decode first (software fallback logged),
// WASAPI audio sink, audio master clock, framedrop drops only
// expired frames, bounded queues with backpressure, deep stock
// for network sources. No separate process; owned popup picture
// embedded in the app window, mouse-transparent, never blocks UI,
// immediate silence on stop. Local files open directly (no relay).
// JS API: init(parentHwnd,hidden,cb) load(url,profile,seekSec,proxy)
// rect(x,y,w,h) show() hide() mute(0/1) volume(v) pause(0/1)
// speed(x) aspect(mode) subtitle(text) seek(sec) position()
// screenshot(pathUtf8)->"ok WxH"|"err msg" (native frame PNG)
// stop() dispose(); cb: hwnd/started/first-audio/perf/error/ended.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <mmsystem.h>
#include <mmdeviceapi.h>
#include <dwmapi.h>
#include <d3d11.h>
#include <d3d10.h> // ID3D10Multithread (no ID3D11Multithread in any SDK header)
#include <dxgi1_2.h>
#include <audioclient.h>
#include <cstdio>
#include <cstdlib>
#include <utility>
#include <cerrno>
#include <cctype>
#include <cstring>
#include <string>
#include <thread>
#include <mutex>
#include <condition_variable>
#include <queue>
#include <atomic>
#include <vector>
#include <algorithm>
#include "audio_gate.h" // pure total-cap gate logic, unit-tested mirror in src/shared/audioGate.ts
#include <cmath>
#define NAPI_VERSION 8
#include <node_api.h>
extern "C" {
#include <libavformat/avformat.h>
#include <libavcodec/avcodec.h>
#include <libavutil/hwcontext.h>
#include <libavutil/time.h>
#include <libavutil/hwcontext_d3d11va.h>
#include <libswresample/swresample.h>
#include <libswscale/swscale.h>
}

// Synchronous step log: async tsfn callbacks and dropped stdout
// left no trace on native crashes. Append+flush before risky
// calls; last line on disk is the crash point. Path env
// TYT_PLAYER_LOG (controller sets logs/live-native.log).
static void nlog(const char* msg){
  char path[MAX_PATH]={0};
  DWORD n=GetEnvironmentVariableA("TYT_PLAYER_LOG",path,sizeof(path));
  if(!n||n>=sizeof(path)){ char tmp[MAX_PATH]={0}; GetTempPathA(sizeof(tmp),tmp);
    snprintf(path,sizeof(path),"%splayer-native.log",tmp); }
  HANDLE h=CreateFileA(path,FILE_APPEND_DATA,FILE_SHARE_READ|FILE_SHARE_WRITE,nullptr,OPEN_ALWAYS,FILE_ATTRIBUTE_NORMAL,nullptr);
  if(h==INVALID_HANDLE_VALUE)return;
  SYSTEMTIME st; GetLocalTime(&st);
  char line[1024]; int len=snprintf(line,sizeof(line),"%02d:%02d:%02d.%03d tid=%lu %s\r\n",
    st.wHour,st.wMinute,st.wSecond,st.wMilliseconds,(unsigned long)GetCurrentThreadId(),msg);
  DWORD wr=0; if(len>0)WriteFile(h,line,(DWORD)len,&wr,nullptr);
  FlushFileBuffers(h); CloseHandle(h);
}
static LONG CALLBACK veh(EXCEPTION_POINTERS* ep){
  DWORD code=ep&&ep->ExceptionRecord?ep->ExceptionRecord->ExceptionCode:0;
  void* addr=ep&&ep->ExceptionRecord?ep->ExceptionRecord->ExceptionAddress:nullptr;
  if(code>=0x80000000&&code!=0xE06D7363){
    HMODULE hm=nullptr; char mod[MAX_PATH]="?";
    if(GetModuleHandleExA(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS|GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,(LPCSTR)addr,&hm)&&hm)
      GetModuleFileNameA(hm,mod,sizeof(mod));
    char b[512]; snprintf(b,sizeof(b),"VEH exception code=0x%08lX addr=%p module=%s offset=0x%llX",
      (unsigned long)code,addr,mod,(unsigned long long)((uintptr_t)addr-(uintptr_t)hm));
    nlog(b);
  }
  return EXCEPTION_CONTINUE_SEARCH;
}
extern "C" BOOL WINAPI DllMain(HINSTANCE h,DWORD reason,LPVOID){
  if(reason==DLL_PROCESS_ATTACH){ DisableThreadLibraryCalls(h);
    AddVectoredExceptionHandler(1,veh); nlog("DllMain attach"); }
  else if(reason==DLL_PROCESS_DETACH){ nlog("DllMain detach"); }
  return TRUE;
}
static HWND g_hwnd=nullptr; static HWND g_parent=nullptr;
static std::atomic<bool> g_quit{false}, g_hidden{true}, g_disposed{false}, g_muted{false}; static std::atomic<double> g_volume{1.0};
static std::atomic<int> g_gen{0};
static std::atomic<bool> g_paused{false};
// Pause handshake: jsPause(true) must not return until the render
// and audio threads have parked, otherwise frames already popped
// (pacing wait / in-flight Present) still present after the pause
// call and the picture visibly advances (CI 2026-12-30: frames
// 34->39, pos 2.5->2.667 while paused=1). Each pause bumps the
// epoch; parked threads ack that epoch.
static std::atomic<long long> g_pauseEpoch{0};
static std::atomic<long long> g_renderPauseAck{-1}, g_audioPauseAck{-1};
static std::atomic<bool> g_renderActive{false}, g_audioActive{false};
static std::atomic<double> g_speed{1.0};
static std::atomic<int> g_aspect{0}; // 0 fit 1 stretch 2 16:9 3 4:3
static std::atomic<long long> g_loadT0{0};
static std::atomic<long long> g_stopOldMs{0}; // loader stop-old cost, in timing breakdown
static std::mutex g_proxyMtx; static std::string g_proxyUrl;
// Seek state (user 2026-12-30: draggable progress where the source
// supports it). Updated by the player run; read by position().
// pos = rebased render PTS (absolute for direct/file sources,
// stream-relative for the relay, whose controller adds the base).
static std::atomic<double> g_posSec{-1}, g_durSec{-1};
static std::atomic<int> g_seekable{0};
// Playback health published for the background fragment
// indexer: it must never compete with foreground demux reads
// before the first frame or while queues run low (user
// 2027-01-01: openMs=0 but firstFrameMs=22559, index done in
// the same instant as the first frame -- cold random header
// reads starved playback for 22s).
static std::atomic<int> g_firstFrameGen{-1};
static std::atomic<long long> g_firstFrameAtUs{0};
static std::atomic<int> g_healthGen{-1};
static std::atomic<long long> g_healthVq{0}, g_healthAq{0};
static std::atomic<bool> g_healthHasVideo{false}, g_healthEof{false};
static std::mutex g_curMtx; static std::string g_curUrl, g_curProfile, g_cacheDir;
static std::mutex g_mtx; static RECT g_rect{0,0,640,360};
static napi_threadsafe_function g_tsfn=nullptr; static std::mutex g_tsfnMtx;
static void callJs(napi_env env,napi_value cb,void*,void* data){
  std::string* sp=(std::string*)data; if(!env||!cb){delete sp;return;}
  napi_value arg=nullptr;
  if(napi_create_string_utf8(env,sp->c_str(),sp->size(),&arg)!=napi_ok||!arg){delete sp;return;}
  napi_value undef; napi_get_undefined(env,&undef);
  napi_call_function(env,undef,cb,1,&arg,nullptr);
  bool pending=false; napi_is_exception_pending(env,&pending);
  if(pending){napi_value ex; napi_get_and_clear_last_exception(env,&ex);}
  delete sp;
}
static void out(const std::string&s){ nlog(s.c_str());
  napi_threadsafe_function fn=nullptr;
  {std::lock_guard<std::mutex>lk(g_tsfnMtx); fn=g_tsfn;}
  if(!fn)return;
  auto* sp=new std::string(s);
  if(napi_call_threadsafe_function(fn,sp,napi_tsfn_nonblocking)!=napi_ok)delete sp;
}
static void placeWindowImpl();
static const UINT WM_TYT_PLACE=WM_APP+0x54;
static LRESULT CALLBACK WndProc(HWND h,UINT m,WPARAM w,LPARAM l){
  if(m==WM_TYT_PLACE){placeWindowImpl();return 0;}
  if(m==WM_SHOWWINDOW){char b[96];snprintf(b,sizeof b,"WM_SHOWWINDOW show=%d status=%lld",(int)w,(long long)l);nlog(b);}
  if(m==WM_NCHITTEST) return HTTRANSPARENT;
  if(m==WM_ERASEBKGND) return 1;
  if(m==WM_MOUSEACTIVATE) return MA_NOACTIVATE;
  return DefWindowProcW(h,m,w,l);
}
// Owned WS_POPUP, not WS_CHILD: Chromium's compositor surface is a
// sibling child HWND and covers a GDI/D3D child (frames render,
// user sees black). Owned popup stays above owner; HTTRANSPARENT
// keeps clicks passing to the UI underneath.
static void drawSubtitle();
// Window placement runs ONLY on the window-owner thread (Electron
// main): sync callers are already there, async callers (render /
// perf threads) post WM_TYT_PLACE and the owner evaluates the
// CURRENT g_hidden/rect when the message is processed. The old
// async SetWindowPos captured the hide/show flag at call time:
// the render thread queued an async HIDE at the prebuffer gate
// (g_hidden still true, JS started callback not yet delivered),
// JS then showed the picture synchronously, and the stale queued
// HIDE landed after it -- sound with no picture until the perf
// watchdog re-showed ~0.5s later, on every open (user log
// 2027-01-02 19:18: started, perf vis=0 hidden=0, "window hidden
// while playing, re-show"). Evaluating state at execution time
// makes every ordering end at the current intent: modal hide,
// audio-only hide and load hide all still win, started show is
// never undone by a stale request.
static void placeWindowImpl(){
  if(!g_hwnd||!IsWindow(g_hwnd))return;
  RECT rr;{std::lock_guard<std::mutex>lk(g_mtx);rr=g_rect;}
  POINT pt={rr.left,rr.top};
  if(g_parent&&IsWindow(g_parent))ClientToScreen(g_parent,&pt);
  // Hidden means hidden: while a file is still opening (or audio-
  // only / error), the black picture popup must not cover the
  // renderer's loading/error UI underneath it. The old code
  // SWP_SHOWWINDOWed unconditionally, so a slow open was a silent
  // black screen (user 2026-12-30: 打不开的样子). Position/size
  // still track so show-on-started lands correctly.
  if(g_hidden.load()){
    SetWindowPos(g_hwnd,HWND_TOP,pt.x,pt.y,rr.right>0?rr.right:640,rr.bottom>0?rr.bottom:360,
      SWP_NOACTIVATE|SWP_HIDEWINDOW);
    drawSubtitle(); return;
  }
  ShowWindow(g_hwnd,SW_SHOWNOACTIVATE);
  SetWindowPos(g_hwnd,HWND_TOP,pt.x,pt.y,rr.right>0?rr.right:640,rr.bottom>0?rr.bottom:360,
    SWP_NOACTIVATE|SWP_SHOWWINDOW);
  drawSubtitle();
}
static void placeWindow(bool sync=false){
  if(sync){placeWindowImpl();return;}
  if(g_hwnd&&IsWindow(g_hwnd))PostMessageW(g_hwnd,WM_TYT_PLACE,0,0);
}

// ---- Subtitle overlay: layered owned popup above the picture
// (renderer DOM sits UNDER the native picture popup, so external
// .srt cues must be drawn natively). Mouse-transparent, no focus.
static HWND g_subHwnd=nullptr;
static std::mutex g_subMtx; static std::wstring g_subText;
// Last presented frame (ref clone, cheap for hw frames) kept for
// 截图: screenshot encodes this native frame at video resolution,
// never a window capture. Replaced on every presented frame,
// cleared on load/stop/dispose so a stale file's frame can never
// be saved. Paused playback keeps it, so pause-then-shoot works.
static std::mutex g_lastMtx; static AVFrame* g_lastFrame=nullptr;
static void clearLastFrame(){
  std::lock_guard<std::mutex>lk(g_lastMtx);
  if(g_lastFrame)av_frame_free(&g_lastFrame);
}
static void drawSubtitle(){
  if(!g_subHwnd||!IsWindow(g_subHwnd))return;
  RECT rr;{std::lock_guard<std::mutex>lk(g_mtx);rr=g_rect;}
  int W=rr.right>0?rr.right:640, H=rr.bottom>0?rr.bottom:360;
  int subH=(std::max)(56,(std::min)(140,H/5));
  POINT pt={rr.left,rr.top+H-subH};
  if(g_parent&&IsWindow(g_parent))ClientToScreen(g_parent,&pt);
  std::wstring text;{std::lock_guard<std::mutex>lk(g_subMtx);text=g_subText;}
  if(text.empty()||g_hidden.load()){ShowWindow(g_subHwnd,SW_HIDE);return;}
  HDC screen=GetDC(nullptr); HDC dc=CreateCompatibleDC(screen);
  BITMAPINFO bi{}; bi.bmiHeader.biSize=sizeof(BITMAPINFOHEADER);
  bi.bmiHeader.biWidth=W; bi.bmiHeader.biHeight=-subH; bi.bmiHeader.biPlanes=1;
  bi.bmiHeader.biBitCount=32; bi.bmiHeader.biCompression=BI_RGB;
  void* bits=nullptr;
  HBITMAP bmp=CreateDIBSection(dc,&bi,DIB_RGB_COLORS,&bits,nullptr,0);
  if(!bmp){DeleteDC(dc);ReleaseDC(nullptr,screen);return;}
  HGDIOBJ oldBmp=SelectObject(dc,bmp);
  memset(bits,0,(size_t)W*subH*4);
  int fontPx=(std::max)(18,(std::min)(42,H/14));
  HFONT font=CreateFontW(-fontPx,0,0,0,FW_BOLD,0,0,0,DEFAULT_CHARSET,
    OUT_DEFAULT_PRECIS,CLIP_DEFAULT_PRECIS,ANTIALIASED_QUALITY,DEFAULT_PITCH,L"Microsoft YaHei");
  HGDIOBJ oldFont=SelectObject(dc,font);
  SetBkMode(dc,TRANSPARENT);
  RECT tr{(int)(W*0.06),4,(int)(W*0.94),subH-8};
  RECT calc=tr;
  DrawTextW(dc,text.c_str(),-1,&calc,DT_CENTER|DT_WORDBREAK|DT_CALCRECT);
  int th=calc.bottom-calc.top;
  tr.top=(std::max)(2,subH-th-10); tr.bottom=tr.top+th;
  // translucent backing box (exact 0x010101 -> alpha 150 below)
  HBRUSH bg=CreateSolidBrush(RGB(1,1,1));
  RECT box{(int)(W*0.05),tr.top-4,(int)(W*0.95),tr.bottom+4};
  FillRect(dc,&box,bg); DeleteObject(bg);
  SetTextColor(dc,RGB(10,10,10));
  for(int dx=-2;dx<=2;dx+=2)for(int dy=-2;dy<=2;dy+=2){
    if(!dx&&!dy)continue; RECT o=tr; OffsetRect(&o,dx,dy);
    DrawTextW(dc,text.c_str(),-1,&o,DT_CENTER|DT_WORDBREAK);}
  SetTextColor(dc,RGB(255,255,255));
  DrawTextW(dc,text.c_str(),-1,&tr,DT_CENTER|DT_WORDBREAK);
  // GDI leaves alpha=0; UpdateLayeredWindow(ULW_ALPHA) needs it.
  uint32_t* px=(uint32_t*)bits;
  for(size_t i=0;i<(size_t)W*subH;i++){
    uint32_t c=px[i]&0x00FFFFFF;
    if(c==0x00010101)px[i]=0x96010101;
    else if(c)px[i]=0xFF000000|c;
  }
  POINT src{0,0}; SIZE sz{W,subH};
  BLENDFUNCTION bf{AC_SRC_OVER,0,255,AC_SRC_ALPHA};
  UpdateLayeredWindow(g_subHwnd,screen,&pt,&sz,dc,&src,0,&bf,ULW_ALPHA);
  ShowWindow(g_subHwnd,SW_SHOWNOACTIVATE);
  SetWindowPos(g_subHwnd,HWND_TOP,pt.x,pt.y,W,subH,SWP_NOACTIVATE|SWP_SHOWWINDOW);
  SelectObject(dc,oldFont); DeleteObject(font);
  SelectObject(dc,oldBmp); DeleteObject(bmp);
  DeleteDC(dc); ReleaseDC(nullptr,screen);
}
static void ensureSubtitleWindow(HWND parent){
  if(g_subHwnd&&IsWindow(g_subHwnd))return;
  HMODULE hMod=nullptr;
  GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS|GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,(LPCWSTR)&WndProc,&hMod);
  g_subHwnd=CreateWindowExW(WS_EX_NOACTIVATE|WS_EX_TOOLWINDOW|WS_EX_LAYERED|WS_EX_TRANSPARENT,
    L"TytPlayerKernel",L"",WS_POPUP,0,0,640,80,parent,nullptr,hMod,nullptr);
  if(g_subHwnd)ShowWindow(g_subHwnd,SW_HIDE);
}

// ---- WASAPI (48kHz float stereo shared mode) ----
struct AudioSink{
  IAudioClient* client=nullptr; IAudioRenderClient* render=nullptr;
  UINT32 bufFrames=0; std::atomic<long long> written{0};
  bool ok=false; std::atomic<bool> started{false};
  // CI null sink (env TYT_NULL_AUDIO=1, CI only): runner has
  // no audio device; without it the audio clock never runs and no
  // A/V sync path is tested in CI. Paces writes in realtime behind
  // a simulated 120ms buffer, same math as a real endpoint.
  bool nullSink=false; std::atomic<long long> nullT0{0};
  bool init(){
    char envBuf[8]={0};
    if(GetEnvironmentVariableA("TYT_NULL_AUDIO",envBuf,sizeof(envBuf))&&envBuf[0]=='1'){
      nullSink=true; ok=true; bufFrames=5760; nlog("wasapi null sink (CI A/V sync test)"); return true; }
    HRESULT hrCo=CoInitializeEx(nullptr,COINIT_MULTITHREADED);
    if(FAILED(hrCo)&&hrCo!=RPC_E_CHANGED_MODE)return false;
    IMMDeviceEnumerator* en=nullptr; IMMDevice* dev=nullptr;
    auto cleanup=[&]{if(dev)dev->Release();if(en)en->Release();};
    if(FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator),nullptr,CLSCTX_ALL,__uuidof(IMMDeviceEnumerator),(void**)&en))){cleanup();return false;}
    if(FAILED(en->GetDefaultAudioEndpoint(eRender,eConsole,&dev))){cleanup();return false;}
    if(FAILED(dev->Activate(__uuidof(IAudioClient),CLSCTX_ALL,nullptr,(void**)&client))){cleanup();return false;}
    cleanup();
    WAVEFORMATEX fmt{}; fmt.wFormatTag=WAVE_FORMAT_IEEE_FLOAT; fmt.nChannels=2; fmt.nSamplesPerSec=48000;
    fmt.wBitsPerSample=32; fmt.nBlockAlign=8; fmt.nAvgBytesPerSec=48000*8; fmt.cbSize=0;
    if(FAILED(client->Initialize(AUDCLNT_SHAREMODE_SHARED,0,1200000,0,&fmt,nullptr))){shutdown();return false;}
    if(FAILED(client->GetBufferSize(&bufFrames))||bufFrames==0){shutdown();return false;}
    if(FAILED(client->GetService(__uuidof(IAudioRenderClient),(void**)&render))||!render){shutdown();return false;}
    if(FAILED(client->Start())){shutdown();return false;}
    ok=true; return ok;
  }
  double pos(){ // seconds of audio actually played
    if(nullSink){ if(!started.load())return -1;
      double p=written.load()/48000.0-0.12; return p>0?p:0; }
    if(!ok||!client||!started.load())return -1; UINT32 pad=0;
    if(FAILED(client->GetCurrentPadding(&pad)))return -1;
    long long played=written.load()-(long long)pad; return played>0?played/48000.0:0;
  }
  // Pause = stop the device, keep the queued samples (ffplay
  // SDL_PauseAudioDevice semantics): sound stops now, resume
  // continues contiguously, written/pos stay frozen. Null sink
  // has no device; its pacing rebases in write() after a park.
  void setPaused(bool p){ if(nullSink||!client||!ok)return;
    if(p)client->Stop(); else client->Start(); }
  void write(const float* data,int frames,int gen){
    if(nullSink){ if(!data||frames<=0)return;
      long long t0=nullT0.load(); if(!t0){t0=av_gettime();nullT0=t0;}
      long long target=t0+(written.load()+frames)*1000000LL/48000-120000;
      // After a pause/stall the target is far in the past; without
      // rebasing, writes burst until written catches wall time and
      // the audio clock sprints, dropping video frames on resume.
      long long now0=av_gettime();
      if(target<now0-200000){ nullT0=now0+120000-written.load()*1000000LL/48000;
        target=nullT0.load()+(written.load()+frames)*1000000LL/48000-120000; }
      while(gen==g_gen.load()&&!g_quit.load()){
        long long now=av_gettime(); if(now>=target)break;
        Sleep((DWORD)std::min<long long>(5,(target-now)/1000+1)); }
      if(gen!=g_gen.load()||g_quit.load())return;
      written+=frames; started=true; return; }
    if(!ok||!client||!render||!data||frames<=0)return;
    int done=0;
    while(done<frames&&gen==g_gen.load()&&!g_quit.load()){
      UINT32 pad=0; if(FAILED(client->GetCurrentPadding(&pad)))return;
      UINT32 freeF=bufFrames>pad?bufFrames-pad:0;
      if(!freeF){Sleep(2);continue;}
      UINT32 n=std::min<UINT32>(freeF,(UINT32)(frames-done));
      BYTE* buf=nullptr; if(FAILED(render->GetBuffer(n,&buf))||!buf)return;
      if(g_muted.load()) memset(buf,0,n*8); else {memcpy(buf,data+done*2,n*8); double v=g_volume.load(); if(v<0.999){float* fb=(float*)buf;for(UINT32 i=0;i<n*2;i++)fb[i]*=(float)v;}}
      render->ReleaseBuffer(n,0); written+=n; done+=n; started=true;
    }
  }
  double paddingSec(){if(nullSink)return 0.12;if(!ok||!client)return 0;UINT32 pad=0;return FAILED(client->GetCurrentPadding(&pad))?0:pad/48000.0;}
  double latencySec(){if(nullSink)return 0;if(!ok||!client)return 0;REFERENCE_TIME lat=0;return FAILED(client->GetStreamLatency(&lat))?0:lat/1e7;}
  void reset(){ if(nullSink){written=0;started=false;nullT0=0;return;}
    if(client&&ok){client->Stop();client->Reset();written=0;started=false;client->Start();} }
  // Immediate silence: Stop+Reset discards queued samples (muting
  // only zeroes future writes; queued audio kept sounding after
  // closing live).
  void silence(){ if(nullSink){written=0;started=false;nullT0=0;return;}
    if(client&&ok){client->Stop();client->Reset();written=0;started=false;} }
  void shutdown(){ if(nullSink){written=0;started=false;nullT0=0;ok=false;nullSink=false;return;}
    if(client){client->Stop();client->Reset();}
    if(render){render->Release();render=nullptr;}
    if(client){client->Release();client=nullptr;}
    ok=false;started=false;written=0; }
};
static AudioSink g_wasObj; static std::mutex g_wasMtx;

// ---- Bounded queues: demux never blocks on a full queue (blocking
// starves the interleaved other stream). Video overflow clears to
// the next keyframe; audio overflow drops oldest.
static std::atomic<int> g_profile{0}; // bit1 (2) = hls deep-stock profile; single ijkplayer kernel
struct DefaultLoadControl{ // Media3 DefaultLoadControl durations
  static constexpr double bufferForPlaybackMs=600; // gate cap
  static constexpr size_t maxBufferVideoSamples=480; // ~16s TS, ~32s HLS (x2): html5 MSE holds 90-120s, native 8s stock starved on burst/throttle variance
  static constexpr size_t maxBufferAudioSamples=960;
  static bool shouldContinueLoading(size_t vq,size_t aq){size_t m=(g_profile.load()&2)?2:1;return vq<=maxBufferVideoSamples*m&&aq<=maxBufferAudioSamples*m;}
};
struct SampleQueue{
  std::queue<AVPacket*> q; std::mutex m; std::condition_variable cv;
  std::atomic<bool> eof{false}; size_t maxQ=300; bool needKey=false;
  std::atomic<long long> dropped{0};
  void push(AVPacket*p,bool video){
    std::lock_guard<std::mutex>l(m);
    if(video&&needKey&&!(p->flags&AV_PKT_FLAG_KEY)){dropped++;av_packet_free(&p);return;}
    if(q.size()>=maxQ){
      if(video){while(!q.empty()){auto*o=q.front();q.pop();av_packet_free(&o);dropped++;}
        if(!(p->flags&AV_PKT_FLAG_KEY)){needKey=true;dropped++;av_packet_free(&p);cv.notify_one();return;}}
      else{auto*o=q.front();q.pop();av_packet_free(&o);dropped++;}
    }
    needKey=false; q.push(p); cv.notify_one();}
  AVPacket* pop(){std::unique_lock<std::mutex>l(m);
    cv.wait_for(l,std::chrono::milliseconds(100),[&]{return !q.empty()||eof.load();});
    if(q.empty())return nullptr; auto*p=q.front();q.pop();return p;}
  size_t size(){std::lock_guard<std::mutex>l(m);return q.size();}
  void setEof(){eof=true;std::lock_guard<std::mutex>l(m);cv.notify_all();}
};
struct RendererFrameQueue{
  struct Item{AVFrame* fr;double pts,dur;};
  std::queue<Item> q; std::mutex m; std::condition_variable cv;
  std::atomic<bool> eof{false}; size_t maxQ=8;
  bool push(AVFrame* fr,double pts,double dur,int gen){
    std::unique_lock<std::mutex>l(m);
    cv.wait_for(l,std::chrono::milliseconds(100),[&]{return q.size()<maxQ||eof.load();});
    if(gen!=g_gen.load()||g_quit.load()||eof.load()||q.size()>=maxQ)return false;
    q.push({fr,pts,dur}); cv.notify_all(); return true;}
  bool pop(Item& it){std::unique_lock<std::mutex>l(m);
    cv.wait_for(l,std::chrono::milliseconds(100),[&]{return !q.empty()||eof.load();});
    if(q.empty())return false; it=q.front();q.pop();cv.notify_all();return true;}
  size_t size(){std::lock_guard<std::mutex>l(m);return q.size();}
  void setEof(){eof=true;std::lock_guard<std::mutex>l(m);cv.notify_all();}
  void clear(){std::lock_guard<std::mutex>l(m);while(!q.empty()){av_frame_free(&q.front().fr);q.pop();}eof=false;}
};
// Audio master clock (ffplay Clock): pts_drift = pts - walltime at
// set; get extrapolates from the wall clock. WASAPI padding moves
// in ~10ms engine steps, so the drift is blended (alpha) instead
// of reset per AAC frame, which jittered pacing by +-10ms.
struct MediaClock{
  std::mutex m; double pts=NAN, drift=0;
  void setSmooth(double p,double alpha){
    double t=av_gettime()/1e6; std::lock_guard<std::mutex>l(m);
    double nd=p-t;
    if(isnan(pts)||fabs(nd-drift)>0.5)drift=nd; else drift+=(nd-drift)*alpha;
    pts=p; }
  double get(){std::lock_guard<std::mutex>l(m); if(isnan(pts))return NAN;
    // Cap extrapolation: if audio writes stall (source pause /
    // WASAPI underrun) the clock must freeze with the sound, not
    // run ahead on wall time -- video then bursts to catch a
    // phantom clock and freezes (judder html5/MSE does not have,
    // its clock is actual media time).
    double g=drift+av_gettime()/1e6; return g<pts+0.25?g:pts+0.25;}
};
static AVBufferRef* g_hwdev=nullptr; // D3D11VA device, process-wide
static std::mutex g_hwMtx;
static AVBufferRef* ensureHwDevice(){
  std::lock_guard<std::mutex>lk(g_hwMtx);
  if(!g_hwdev&&av_hwdevice_ctx_create(&g_hwdev,AV_HWDEVICE_TYPE_D3D11VA,nullptr,nullptr,0)!=0)
    g_hwdev=nullptr;
  return g_hwdev; }
static enum AVPixelFormat getFmt(AVCodecContext* ctx,const enum AVPixelFormat* f){
  for(auto p=f;*p!=-1;p++) if(*p==AV_PIX_FMT_D3D11){
    if(!g_hwdev) break;
    AVBufferRef* frames=nullptr;
    if(avcodec_get_hw_frames_parameters(ctx,g_hwdev,AV_PIX_FMT_D3D11,&frames)<0||!frames||!frames->data){
      if(frames)av_buffer_unref(&frames); break;}
    auto* fc=(AVHWFramesContext*)frames->data; fc->initial_pool_size=20;
    if(av_hwframe_ctx_init(frames)<0){av_buffer_unref(&frames);break;}
    av_buffer_unref(&ctx->hw_frames_ctx); ctx->hw_frames_ctx=frames;
    return *p;
  }
  for(auto p=f;*p!=-1;p++) if(*p!=AV_PIX_FMT_D3D11) return *p; // software fallback
  return AV_PIX_FMT_NONE;
}
static std::atomic<long long> g_transferFail{0},g_renderMs{0},g_renderN{0},g_renderFail{0};
static std::atomic<int> g_renderPath{0}; // 0=gdi 1=d3d11

// ---- D3D11 presenter: decode texture -> VideoProcessor GPU
// conversion/scale -> flip-discard swapchain -> Present(vsync).
// Software frames upload NV12 to an own device (WARP fallback).
// Any failure logs the HRESULT once and falls back to GDI.
struct VideoRenderer{
  std::mutex m;
  ID3D11Device* dev=nullptr; ID3D11DeviceContext* ctx=nullptr;
  ID3D11VideoDevice* vdev=nullptr; ID3D11VideoContext* vctx=nullptr;
  IDXGISwapChain1* sc=nullptr; HWND hwnd=nullptr; int scW=0,scH=0;
  ID3D11VideoProcessorEnumerator* venum=nullptr; ID3D11VideoProcessor* vp=nullptr;
  int vpW=0,vpH=0,vpOW=0,vpOH=0;
  ID3D11Texture2D* upload=nullptr; int upW=0,upH=0;
  bool ownDevice=false, failed=false, logged=false;
  template<typename T> static void rel(T*&p){if(p){p->Release();p=nullptr;}}
  void releaseAll(){
    rel(vp); rel(venum); rel(sc); rel(upload); rel(vctx); rel(vdev);
    if(ownDevice){rel(ctx);rel(dev);} else {ctx=nullptr;dev=nullptr;}
    ownDevice=false; hwnd=nullptr; scW=scH=vpW=vpH=vpOW=vpOH=upW=upH=0;
  }
  bool init(ID3D11Device* d,ID3D11DeviceContext* c,HWND h,int cw,int ch,bool own){
    if(sc&&dev==d&&hwnd==h){
      if(cw!=scW||ch!=scH){
        rel(vp); rel(venum); vpW=vpH=vpOW=vpOH=0;
        if(FAILED(sc->ResizeBuffers(2,cw,ch,DXGI_FORMAT_B8G8R8A8_UNORM,0)))return false;
        scW=cw; scH=ch;
      }
      return true;
    }
    if(own){d->AddRef();c->AddRef();}
    releaseAll(); failed=false;
    dev=d; ctx=c; hwnd=h; ownDevice=own;
    ID3D10Multithread* mt=nullptr;
    if(SUCCEEDED(ctx->QueryInterface(__uuidof(ID3D10Multithread),(void**)&mt))&&mt){
      mt->SetMultithreadProtected(TRUE); mt->Release();}
    HRESULT hr=dev->QueryInterface(__uuidof(ID3D11VideoDevice),(void**)&vdev);
    if(SUCCEEDED(hr))hr=ctx->QueryInterface(__uuidof(ID3D11VideoContext),(void**)&vctx);
    IDXGIDevice* dxgiDev=nullptr; IDXGIAdapter* adapter=nullptr; IDXGIFactory2* factory=nullptr;
    if(SUCCEEDED(hr))hr=dev->QueryInterface(__uuidof(IDXGIDevice),(void**)&dxgiDev);
    if(SUCCEEDED(hr))hr=dxgiDev->GetAdapter(&adapter);
    if(SUCCEEDED(hr))hr=adapter->GetParent(__uuidof(IDXGIFactory2),(void**)&factory);
    if(SUCCEEDED(hr)){
      DXGI_SWAP_CHAIN_DESC1 sd{}; sd.Width=cw; sd.Height=ch;
      sd.Format=DXGI_FORMAT_B8G8R8A8_UNORM; sd.SampleDesc.Count=1;
      sd.BufferUsage=DXGI_USAGE_RENDER_TARGET_OUTPUT; sd.BufferCount=2;
      sd.Scaling=DXGI_SCALING_STRETCH; sd.SwapEffect=DXGI_SWAP_EFFECT_FLIP_DISCARD;
      sd.AlphaMode=DXGI_ALPHA_MODE_IGNORE;
      hr=factory->CreateSwapChainForHwnd(dev,h,&sd,nullptr,nullptr,&sc);
      if(SUCCEEDED(hr)){factory->MakeWindowAssociation(h,DXGI_MWA_NO_ALT_ENTER); scW=cw; scH=ch;}
    }
    rel(factory); rel(adapter); rel(dxgiDev);
    if(FAILED(hr)||!sc){
      char b[160]; snprintf(b,sizeof b,"d3d11 presenter unavailable hr=0x%08lX fallback gdi",(unsigned long)hr);
      out(b); releaseAll(); failed=true; return false;
    }
    if(!logged){logged=true;
      char b[160]; snprintf(b,sizeof b,"d3d11 presenter ready flip-discard videoprocessor %dx%d own=%d",cw,ch,own?1:0);
      out(b);}
    return true;
  }
  bool ensureVp(int W,int H,int cw,int ch){
    if(vp&&vpW==W&&vpH==H&&vpOW==cw&&vpOH==ch)return true;
    rel(vp); rel(venum);
    D3D11_VIDEO_PROCESSOR_CONTENT_DESC cd{};
    cd.InputFrameFormat=D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
    cd.InputWidth=W; cd.InputHeight=H; cd.OutputWidth=cw; cd.OutputHeight=ch;
    cd.Usage=D3D11_VIDEO_USAGE_PLAYBACK_NORMAL;
    HRESULT hr=vdev->CreateVideoProcessorEnumerator(&cd,&venum);
    if(SUCCEEDED(hr))hr=vdev->CreateVideoProcessor(venum,0,&vp);
    if(FAILED(hr)){char b[128];snprintf(b,sizeof b,"d3d11 videoprocessor failed hr=0x%08lX fallback gdi",(unsigned long)hr);out(b);return false;}
    vpW=W;vpH=H;vpOW=cw;vpOH=ch; return true;
  }
  bool present(ID3D11Texture2D* tex,UINT slice,int W,int H,int cw,int ch,bool vsync){
    if(!sc||!ensureVp(W,H,cw,ch))return false;
    ID3D11Texture2D* back=nullptr;
    HRESULT hr=sc->GetBuffer(0,__uuidof(ID3D11Texture2D),(void**)&back);
    if(FAILED(hr)||!back)return false;
    ID3D11RenderTargetView* rtv=nullptr;
    if(SUCCEEDED(dev->CreateRenderTargetView(back,nullptr,&rtv))&&rtv){
      const float black[4]={0,0,0,1}; ctx->ClearRenderTargetView(rtv,black); rtv->Release();}
    D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC ovd{};
    ovd.ViewDimension=D3D11_VPOV_DIMENSION_TEXTURE2D; ovd.Texture2D.MipSlice=0;
    ID3D11VideoProcessorOutputView* ov=nullptr;
    hr=vdev->CreateVideoProcessorOutputView(back,venum,&ovd,&ov);
    D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC ivd{};
    ivd.FourCC=0; ivd.ViewDimension=D3D11_VPIV_DIMENSION_TEXTURE2D;
    ivd.Texture2D.MipSlice=0; ivd.Texture2D.ArraySlice=slice;
    ID3D11VideoProcessorInputView* iv=nullptr;
    if(SUCCEEDED(hr))hr=vdev->CreateVideoProcessorInputView(tex,venum,&ivd,&iv);
    if(SUCCEEDED(hr)){
      int dw=cw, dh=ch; int am=g_aspect.load();
      if(am!=1){ double tr=am==2?16.0/9.0:am==3?4.0/3.0:(double)W/H;
        if((double)cw/ch>tr){dh=ch;dw=(std::max)(1,(int)(ch*tr));}
        else{dw=cw;dh=(std::max)(1,(int)(cw/tr));} }
      RECT src{0,0,W,H}, dst{(cw-dw)/2,(ch-dh)/2,(cw-dw)/2+dw,(ch-dh)/2+dh};
      vctx->VideoProcessorSetStreamSourceRect(vp,0,TRUE,&src);
      vctx->VideoProcessorSetStreamDestRect(vp,0,TRUE,&dst);
      vctx->VideoProcessorSetOutputTargetRect(vp,TRUE,&dst);
      D3D11_VIDEO_PROCESSOR_STREAM stream{}; stream.Enable=TRUE; stream.pInputSurface=iv;
      hr=vctx->VideoProcessorBlt(vp,ov,0,1,&stream);
    }
    rel(iv); rel(ov); rel(back);
    if(FAILED(hr))return false;
    hr=sc->Present(vsync?1:0,0);
    if(hr==DXGI_ERROR_DEVICE_REMOVED||hr==DXGI_ERROR_DEVICE_RESET){
      out("d3d11 device removed fallback gdi"); releaseAll(); failed=true; return false;}
    return SUCCEEDED(hr);
  }
  bool presentHw(AVFrame* fr,int cw,int ch,bool vsync){
    if(failed||!fr->hw_frames_ctx)return false;
    auto* fc=(AVHWFramesContext*)fr->hw_frames_ctx->data;
    if(!fc||!fc->device_ctx)return false;
    auto* dc=(AVD3D11VADeviceContext*)fc->device_ctx->hwctx;
    if(!dc||!dc->device||!dc->device_context)return false;
    if(!init((ID3D11Device*)dc->device,(ID3D11DeviceContext*)dc->device_context,g_hwnd,cw,ch,false))return false;
    auto* tex=(ID3D11Texture2D*)fr->data[0];
    UINT slice=(UINT)(intptr_t)fr->data[1];
    if(!tex)return false;
    return present(tex,slice,fr->width,fr->height,cw,ch,vsync);
  }
  bool presentSw(AVFrame* fr,int cw,int ch,bool vsync){
    if(failed)return false;
    if(!ownDevice){
      releaseAll();
      ID3D11Device* d=nullptr; ID3D11DeviceContext* c=nullptr;
      D3D_FEATURE_LEVEL fl=D3D_FEATURE_LEVEL_11_0;
      HRESULT hr=D3D11CreateDevice(nullptr,D3D_DRIVER_TYPE_HARDWARE,nullptr,
        D3D11_CREATE_DEVICE_BGRA_SUPPORT,nullptr,0,D3D11_SDK_VERSION,&d,&fl,&c);
      if(FAILED(hr))hr=D3D11CreateDevice(nullptr,D3D_DRIVER_TYPE_WARP,nullptr,
        D3D11_CREATE_DEVICE_BGRA_SUPPORT,nullptr,0,D3D11_SDK_VERSION,&d,&fl,&c);
      if(FAILED(hr)||!d){char b[128];snprintf(b,sizeof b,"d3d11 device create failed hr=0x%08lX fallback gdi",(unsigned long)hr);out(b);failed=true;return false;}
      bool ok=init(d,c,g_hwnd,cw,ch,true); d->Release(); c->Release();
      if(!ok)return false;
    }
    if(!init(dev,ctx,g_hwnd,cw,ch,true))return false;
    int W=fr->width,H=fr->height;
    if(!upload||upW!=W||upH!=H){
      rel(upload);
      D3D11_TEXTURE2D_DESC td{}; td.Width=W; td.Height=H; td.MipLevels=1; td.ArraySize=1;
      td.Format=DXGI_FORMAT_NV12; td.SampleDesc.Count=1;
      td.Usage=D3D11_USAGE_DEFAULT; td.BindFlags=D3D11_BIND_SHADER_RESOURCE;
      if(FAILED(dev->CreateTexture2D(&td,nullptr,&upload)))return false;
      upW=W;upH=H;
    }
    static thread_local SwsContext* sws=nullptr; static thread_local int sW=0,sH=0,sF=0;
    static thread_local std::vector<uint8_t> nv12;
    if(!sws||sW!=W||sH!=H||sF!=fr->format){sws_freeContext(sws);
      sws=sws_getContext(W,H,(AVPixelFormat)fr->format,W,H,AV_PIX_FMT_NV12,SWS_FAST_BILINEAR,nullptr,nullptr,nullptr);
      if(!sws)return false; sW=W;sH=H;sF=fr->format; nv12.resize((size_t)W*H*3/2);}
    uint8_t* dst[4]={nv12.data(),nv12.data()+(size_t)W*H,nullptr,nullptr};
    int dstride[4]={W,W,0,0};
    sws_scale(sws,fr->data,fr->linesize,0,H,dst,dstride);
    ctx->UpdateSubresource(upload,0,nullptr,nv12.data(),W,(UINT)nv12.size());
    return present(upload,0,W,H,cw,ch,vsync);
  }
};
static VideoRenderer g_presenter;
static bool renderFrame(AVFrame* fr,bool vsync){
  if(!fr||!g_hwnd||!IsWindow(g_hwnd))return false; auto rt0=av_gettime();
  { AVFrame* c=av_frame_clone(fr);
    if(c){ std::lock_guard<std::mutex>lk(g_lastMtx);
      if(g_lastFrame)av_frame_free(&g_lastFrame); g_lastFrame=c; } }
  RECT rc; GetClientRect(g_hwnd,&rc);
  if(rc.right>0&&rc.bottom>0){
    std::lock_guard<std::mutex>plk(g_presenter.m);
    bool gpu=(fr->format==AV_PIX_FMT_D3D11)
      ? g_presenter.presentHw(fr,rc.right,rc.bottom,vsync)
      : g_presenter.presentSw(fr,rc.right,rc.bottom,vsync);
    if(gpu){g_renderPath=1;g_renderMs+=(av_gettime()-rt0)/1000;g_renderN++;return true;}
    g_renderPath=0;
  }
  // GDI fallback.
  AVFrame* sw=fr; AVFrame* tmp=nullptr;
  if(fr->format==AV_PIX_FMT_D3D11){tmp=av_frame_alloc(); tmp->format=AV_PIX_FMT_NV12;
    if(av_hwframe_transfer_data(tmp,fr,0)<0){g_transferFail++;av_frame_free(&tmp);return false;} sw=tmp;}
  int W=sw->width,H=sw->height;
  if(W<=0||H<=0||rc.right<=0||rc.bottom<=0){if(tmp)av_frame_free(&tmp);return false;}
  int dw=rc.right, dh=rc.bottom; int am=g_aspect.load();
  if(am!=1){ double tr=am==2?16.0/9.0:am==3?4.0/3.0:(double)W/H;
    if((double)rc.right/rc.bottom>tr){dh=rc.bottom;dw=(std::max)(1,(int)(rc.bottom*tr));}
    else{dw=rc.right;dh=(std::max)(1,(int)(rc.right/tr));} }
  static thread_local SwsContext* sws=nullptr; static thread_local int sW=0,sH=0,sF=0,sDW=0,sDH=0;
  static thread_local std::vector<uint8_t> bgra;
  if(!sws||sW!=W||sH!=H||sF!=sw->format||sDW!=dw||sDH!=dh){sws_freeContext(sws);
    sws=sws_getContext(W,H,(AVPixelFormat)sw->format,dw,dh,AV_PIX_FMT_BGRA,SWS_FAST_BILINEAR,nullptr,nullptr,nullptr);
    if(!sws){if(tmp)av_frame_free(&tmp);return false;}
    sW=W;sH=H;sF=sw->format;sDW=dw;sDH=dh; bgra.resize((size_t)dw*dh*4);}
  uint8_t* dst[4]={bgra.data(),nullptr,nullptr,nullptr}; int dstride[4]={dw*4,0,0,0};
  sws_scale(sws,sw->data,sw->linesize,0,H,dst,dstride);
  HDC dc=GetDC(g_hwnd); if(!dc){if(tmp)av_frame_free(&tmp);return false;}
  BITMAPINFO bi{}; bi.bmiHeader.biSize=sizeof(BITMAPINFOHEADER); bi.bmiHeader.biWidth=dw;
  bi.bmiHeader.biHeight=-dh; bi.bmiHeader.biPlanes=1; bi.bmiHeader.biBitCount=32; bi.bmiHeader.biCompression=BI_RGB;
  SetStretchBltMode(dc,COLORONCOLOR);
  if(vsync)DwmFlush(); // phase-lock blit to vsync when on time
  int blit=StretchDIBits(dc,(rc.right-dw)/2,(rc.bottom-dh)/2,dw,dh,0,0,dw,dh,bgra.data(),&bi,DIB_RGB_COLORS,SRCCOPY);
  ReleaseDC(g_hwnd,dc);
  if(tmp)av_frame_free(&tmp);
  if(blit==GDI_ERROR){g_renderFail++;return false;}
  g_renderMs+=(av_gettime()-rt0)/1000; g_renderN++; return true;
}

// ---- Playback: one generation = one channel. Reconnects in place
// on stream end / open failure (relay upstream may splice; the
// demux continuity rule absorbs the timestamp jump).
// Open-phase interrupt context: generation/quit plus a hard
// deadline for avformat_open_input + avformat_find_stream_info.
// Without it a locked/incomplete download or a wedged disk read
// sits in open forever with no error (user log 2026-12-30 13:18:
// "step open" then silence for 9s+, no started/error). The
// deadline is cleared once stream info is in, so normal playback
// reads are never interrupted by it. Stack-allocated per attempt;
// ic (which copies callback+opaque into its AVIOContext) is always
// closed/freed before the attempt scope ends.
struct OpenInterruptCtx{
  int gen=0;
  std::atomic<long long> deadlineUs{0};
  std::atomic<bool> timedOut{false};
};
// Custom AVIO for local files: memory-mapped, demand-paged.
// History: libav file protocol (32KB buffer) cold-opened a 3.4GB
// moov-at-tail mp4 in 8.5s; a 1MB AVIO buffer +
// FILE_FLAG_SEQUENTIAL_SCAN made it WORSE (user log 2026-12-30
// 13:42: openMs=20291 vs 18882 before) -- the mov demuxer jumps
// between boxes, every seek discards the buffer and refills a
// full 1MB, severe read amplification on a cold disk + AV scan.
// Mapping the whole file instead: read=memcpy, seek=pointer
// move, the OS pages in only the pages actually touched (file
// head probe + moov tables + first packets), no amplification.
// BUT the AVIO buffer size is itself the amplification factor:
// user log 2026-12-30 13:50, mmap + 64KB buffer: openMs=20008,
// bytesRead=211419136, seekCount=3223 -- 3223 seeks x 64KB
// buffer refill = 211MB faulted in at cold-disk/AV page-in
// rate (~10MB/s = ~20s). The mov demuxer jump-reads sample
// tables thousands of times; every seek discards the AVIO
// buffer and libav refills it completely. So the buffer is
// 4KB (one page): a seek faults in only the page(s) actually
// read, expected bytesRead ~3223x4KB = ~13MB, open ~1-2s at
// the same page-in rate. Playback is sequential: 4KB fills
// just mean more read callbacks, and mmap memcpy / ReadFile
// of 4KB is cheap even at high bitrate (10MB/s = 2500 fills/s,
// negligible CPU); CI gates frame advance/fps on this.
// Mapping failure (huge file, network drive, locked) falls back
// to plain file IO with the same 4KB buffer and
// FILE_FLAG_RANDOM_ACCESS (demuxer access is seek-heavy, never
// sequential-scan). Share mode allows reading a file still being
// downloaded; mapped length is the size at open, reads past it
// return EOF. If the file is truncated under us, touching a
// page past the new EOF raises EXCEPTION_IN_PAGE_ERROR -- the
// memcpy is SEH-guarded and reports EOF instead of crashing.
// IO counters (bytesRead/seekCount) are logged at open_input /
// find_stream_info done: if bytesRead is only tens of MB yet
// openMs is still ~20s, the time is AV full-file scan or the
// disk itself, not our read pattern -- one log settles it.
// That log came (2026-12-30 15:37, new 3.33GB mp4): 4KB buffer
// cut bytesRead 211MB -> 14.6MB as predicted, but openMs was
// still 40982 with seekCount=3544 (hot reopen 103ms, same
// bytesRead). So the cost is 3544 scattered page faults at
// ~11ms random-seek each on the cold disk, not bandwidth.
// Fix: before open_input, walk top-level ISO-BMFF box headers
// (a handful of reads), locate moov, and sequentially prefetch
// moov + file head into the page cache (PrefetchVirtualMemory
// + in-order page touch, so it is guaranteed warm, in order --
// sequential fault-in is what disk readahead/AV handle well).
// The demuxer's thousands of sample-table jump-reads then hit
// cache. Jump reads outside the prefetched ranges (mkv cues,
// user seek) issue a 1MB PrefetchVirtualMemory ahead. Logs
// moovOff/moovSize/prefetchMs/prefetchBytes + realSeek vs
// querySeek (SEEK_CUR tell / same-position) so the next user
// log proves prefetch coverage and true jump count.
// Lifecycle: AVFMT_FLAG_CUSTOM_IO means libav never closes pb;
// closeIc() frees pb + unmaps + closes handles on EVERY exit
// path (open failure included). Network/relay paths untouched.
struct LocalAvioState{
  HANDLE h=nullptr;
  HANDLE mapping=nullptr;
  const uint8_t* view=nullptr;
  int64_t size=0;   // snapshot at open
  int64_t pos=0;
  int64_t bytesRead=0;
  long long seekCount=0;      // all seek callbacks (compat)
  long long realSeekCount=0;  // position actually changed
  long long querySeekCount=0; // AVSEEK_SIZE / tell / same pos
  bool mmap=false;
  int64_t moovOff=-1, moovSize=0;
  // Fragmented MP4 (empty_moov at head ~1KB + thousands of
  // moof/mdat): user logs 2026-12-30 16:47 file B moovOff=24
  // moovSize=1114 openMs=24670 seekCount=3724 vs file A real
  // moov at tail prefetch openMs=70 seekCount=1. The 1114-byte
  // moov IS the real moov -- it just holds no sample tables;
  // the demuxer scans every moof to build the fragment index.
  // With an mfra index at EOF, use_mfra_for=pts stops the scan
  // (local ffmpeg proof: 121 seeks -> 3 on a 120-fragment file)
  // but libav then reports duration of the first fragment only,
  // so fragDurSec is parsed from tfra here and overrides it.
  bool fragmented=false;
  bool hasMfra=false;
  int64_t mfraOff=-1, mfraSize=0;
  double fragDurSec=-1;
  // Fragmented WITHOUT mfra (user 2026-12-30 18:20: 1.76GB,
  // frag=1 mfra=0, openMs=36281, seekCount=3606, hot 113ms):
  // use_mfra_for unconditional does nothing without mfra (local
  // proof 121 real seeks either way) and max_index_size does
  // not stop the walk (1551 seeks at cap 4096 and at 0). What
  // stops the scan is presenting the AVIO as non-seekable
  // for the whole playback (local proof: 2 seeks, 0 real,
  // first frame from fragment 1; restoring seekable after
  // open re-arms the scan at the first root switch inside
  // av_read_frame -- user 2027-01-02 19:29 readBlockMs=
  // 15072, avioJumps=2414, see openLocalAvio) -- VLC's own
  // mp4 demuxer likewise parses fragments lazily instead
  // of indexing the whole file up front; mpv via lavf has
  // the same scan we had. avformat_seek_file
  // then silently clamps to fragment 1 (returns 0, lands at
  // pts 0 -- local proof), and avio_seek+avformat_flush does
  // not reset mov fragment state either. So seek on this
  // shape is ours: reopen with a splice AVIO presenting
  // [ftyp..first moof) + [target moof..EOF), which the
  // demuxer reads as a fragmented stream starting at the
  // target fragment with absolute tfdt timestamps (local
  // proof: splice at moof#100 -> first audio pts 100.05s;
  // DASH sidx shape likewise; EOF clean at last fragment).
  // Duration: mvhd if set, else bytes/sec from the first
  // fragments in the prefetched head (estimate), corrected
  // to exact by a throttled background box-walk index that
  // is cached in the data dir (path+size+mtime) so the
  // second open has exact duration + seek map immediately.
  int64_t firstMoofOff=-1;
  int64_t firstFragEnd=-1;  // end of first moof+mdat (true prefetch range)
  double firstFragSec=-1;   // tfdt of first fragment (start_time when probe skipped)
  int64_t spliceOff=0;      // file offset of target moof, 0=none
  double spliceBaseSec=-1;  // tfdt time of the splice moof
  double fragIntervalSec=0; // avg fragment duration (estimate)
  double mvhdDurSec=-1;
  bool fragDurExact=false;
  int64_t mtime=0;          // FILETIME ticks, cache validation
  std::string pathUtf8, cacheDir;
  std::vector<std::pair<int,int64_t>> timescales;
  bool fragNoMfra() const { return fragmented&&!hasMfra; }
  int64_t virtualSize() const {
    return spliceOff>0&&firstMoofOff>=0
      ? firstMoofOff+(size-spliceOff) : size; }
  int64_t virtualToFile(int64_t v) const {
    return spliceOff>0&&firstMoofOff>=0&&v>=firstMoofOff
      ? spliceOff+(v-firstMoofOff) : v; }
  std::string boxList; // "ftyp@0+24,moov@24+1114,moof@..+.."
  int64_t prefetchBytes=0;    // initial head+moov prefetch
  int64_t prefetchMs=0;
  int64_t jumpPrefetchBytes=0;
  int64_t prevReadEnd=-1;
  // AVIO read stats until first video packet (demux freezes):
  // 2027-01-02 splice resume readBlockMs=15816 with
  // prefetchMs=56 -- touch claimed warm yet one
  // av_read_frame blocked 15.8s. These fields name where
  // the demuxer actually read (range/jumps/max single read
  // + its offset) so the next log separates cold faults
  // outside the prefetched range from a demuxer scan.
  bool statsFrozen=false;
  int64_t avioReads=0, avioJumpReads=0, avioBytes=0;
  int64_t avioMaxReadMs=0, avioMaxReadOff=-1;
  int64_t avioMinOff=-1, avioMaxOff=-1;
  int64_t splicePreBytes=0, splicePreMs=0; // true sequential splice pre-read
  OpenInterruptCtx* ictx=nullptr;
};
static bool localAvioInterrupted(LocalAvioState* st){
  if(!st->ictx)return false;
  if(st->ictx->gen!=g_gen.load()||g_quit.load())return true;
  long long dl=st->ictx->deadlineUs.load();
  if(dl>0&&av_gettime()>dl){st->ictx->timedOut=true;return true;}
  return false;
}
// PrefetchVirtualMemory resolved dynamically (Win8+; avoids
// _WIN32_WINNT header gating). Range entry layout matches
// WIN32_MEMORY_RANGE_ENTRY.
struct PrefetchRange{ void* addr; SIZE_T bytes; };
typedef BOOL (WINAPI *PrefetchVirtualMemoryFn)(HANDLE,ULONG_PTR,PrefetchRange*,ULONG);
static PrefetchVirtualMemoryFn resolvePrefetch(){
  static PrefetchVirtualMemoryFn fn=nullptr; static bool tried=false;
  if(!tried){ tried=true;
    HMODULE k=GetModuleHandleW(L"kernel32.dll");
    if(k)fn=(PrefetchVirtualMemoryFn)GetProcAddress(k,"PrefetchVirtualMemory"); }
  return fn;
}
// SEH guards in POD-only helpers: MSVC C2712 forbids __try in
// functions requiring object unwinding (prefetchLocalRange owns
// a std::vector scratch), so the guarded touch/memcpy live here
// with pointer/length params only. Guards stay: a downloading
// file truncated under the mapping must fault to EOF/break,
// never crash.
static bool sehTouchPage(const uint8_t* p){
  __try{ volatile uint8_t v=*p; (void)v; }
  __except(EXCEPTION_EXECUTE_HANDLER){ return false; }
  return true;
}
static bool sehMemcpy(void* dst,const void* src,size_t n){
  __try{ memcpy(dst,src,n); }
  __except(EXCEPTION_EXECUTE_HANDLER){ return false; }
  return true;
}
// Sequentially warm the range starting at off, length len,
// into the page cache. mmap:
// PrefetchVirtualMemory + touch one byte per page IN ORDER
// (guarantees warm; sequential fault-in lets disk readahead
// and AV scan run sequentially instead of 3544 random faults).
// touch=false (jump prefetch on the read path): issue the OS
// prefetch only, never block the demuxer touching pages.
// File fallback: sequential ReadFile into scratch, pointer
// restored. Returns bytes covered. Interrupt-aware.
static int64_t prefetchLocalRange(LocalAvioState& st,int64_t off,int64_t len,bool touch){
  if(len<=0||off<0||off>=st.size)return 0;
  len=std::min(len,st.size-off);
  int64_t pageOff=off&~int64_t(4095);
  int64_t pageEnd=std::min(st.size,(off+len+4095)&~int64_t(4095));
  if(st.view){
    if(PrefetchVirtualMemoryFn fn=resolvePrefetch()){
      PrefetchRange r{ (void*)(st.view+pageOff),(SIZE_T)(pageEnd-pageOff) };
      fn(GetCurrentProcess(),1,&r,0);
    }
    if(touch){
      long long page=0;
      for(int64_t p=pageOff;p<pageEnd;p+=4096,page++){
        if((page&255)==0&&localAvioInterrupted(&st))break;
        if(!sehTouchPage(st.view+p))break;
      }
    }
    return pageEnd-pageOff;
  }
  if(!touch)return 0; // fallback jump prefetch would block reads
  std::vector<uint8_t> scratch(256*1024);
  LARGE_INTEGER dist; dist.QuadPart=pageOff;
  if(!SetFilePointerEx(st.h,dist,nullptr,FILE_BEGIN))return 0;
  int64_t done=0;
  while(done<pageEnd-pageOff){
    if(localAvioInterrupted(&st))break;
    DWORD want=(DWORD)std::min<int64_t>((int64_t)scratch.size(),pageEnd-pageOff-done);
    DWORD got=0;
    if(!ReadFile(st.h,scratch.data(),want,&got,nullptr)||got==0)break;
    done+=got;
  }
  dist.QuadPart=st.pos;
  SetFilePointerEx(st.h,dist,nullptr,FILE_BEGIN);
  return done;
}
static bool readLocalAt(LocalAvioState& st,int64_t off,uint8_t* buf,int n){
  if(off<0||off+n>st.size)return false;
  if(st.view){
    return sehMemcpy(buf,st.view+off,(size_t)n);
  }
  LARGE_INTEGER dist; dist.QuadPart=off;
  if(!SetFilePointerEx(st.h,dist,nullptr,FILE_BEGIN))return false;
  DWORD got=0;
  bool ok=ReadFile(st.h,buf,(DWORD)n,&got,nullptr)&&got==(DWORD)n;
  dist.QuadPart=st.pos;
  SetFilePointerEx(st.h,dist,nullptr,FILE_BEGIN);
  return ok;
}
// --- ISO-BMFF box walk for prefetch + fragmented detection ---
// Box header parse handles size=1 (64-bit largesize), size=0
// (to parent end / EOF), and any type (free/skip/uuid/wide/
// mdat/moov/moof/mfra...): walk jumps by declared size, so
// only header pages fault. The walk does NOT stop at moov:
// a small moov at the head followed by moof means fragmented
// MP4 (empty_moov, no sample tables in moov) -- user file B
// moovOff=24 moovSize=1114 seekCount=3724 openMs=24670, vs
// file A real tail moov 10MB prefetch openMs=70 seekCount=1.
// Walking thousands of moof headers cold would fault exactly
// like the demuxer scan, so once fragmented is detected the
// walk stops and the mfra index at EOF (mfro trailer) is
// located instead: use_mfra_for=pts then stops libav scanning
// every moof (local ffmpeg proof on a 120-fragment file:
// 121 seeks -> 3; duration then reads as first fragment only,
// so fragDurSec is parsed from tfra below and overrides it).
static uint32_t be32at(const uint8_t* p){
  return ((uint32_t)p[0]<<24)|((uint32_t)p[1]<<16)|((uint32_t)p[2]<<8)|p[3];
}
static uint64_t be64at(const uint8_t* p){
  return ((uint64_t)be32at(p)<<32)|be32at(p+4);
}
static bool readBoxHdr(LocalAvioState& st,int64_t off,int64_t limit,
                       int64_t& boxSize,char type[5],int& hdrLen){
  if(off<0||off+8>limit||off+8>st.size)return false;
  uint8_t hdr[16];
  if(!readLocalAt(st,off,hdr,16))return false;
  uint32_t sz32=be32at(hdr);
  memcpy(type,hdr+4,4); type[4]=0;
  hdrLen=8;
  if(sz32==1){ hdrLen=16; boxSize=(int64_t)be64at(hdr+8); }
  else if(sz32==0){ boxSize=limit-off; }
  else boxSize=sz32;
  return boxSize>=hdrLen&&boxSize>0;
}
// Track timescales from moov>trak>(tkhd track_id, mdia>mdhd
// timescale); fragmented moov is ~1KB, cap the parse anyway.
static void collectTimescales(LocalAvioState& st,int64_t off,int64_t end,
                              int depth,int curTrack,
                              std::vector<std::pair<int,int64_t>>& out){
  if(depth>4)return;
  for(int iter=0;iter<128&&off+8<=end;iter++){
    int64_t boxSize=0; char type[5]; int hdrLen=8;
    if(!readBoxHdr(st,off,end,boxSize,type,hdrLen))return;
    int64_t boxEnd=std::min(end,off+boxSize);
    uint8_t body[32];
    int bodyLen=(int)std::min<int64_t>(32,boxEnd-off-hdrLen);
    bool haveBody=bodyLen>=4&&readLocalAt(st,off+hdrLen,body,bodyLen);
    if(haveBody&&!strcmp(type,"mvhd")){
      int ver=body[0];
      int tsOff=4+(ver==1?16:8);
      int durLen=ver==1?8:4;
      if(bodyLen>=tsOff+4+durLen){
        int64_t ts=be32at(body+tsOff);
        uint64_t dur=ver==1?be64at(body+tsOff+4):be32at(body+tsOff+4);
        if(ts>0&&dur>0)st.mvhdDurSec=(double)dur/(double)ts;
      }
    }else if(haveBody&&!strcmp(type,"tkhd")){
      int ver=body[0];
      int idOff=4+(ver==1?16:8);
      if(bodyLen>=idOff+4)curTrack=(int)be32at(body+idOff);
    }else if(haveBody&&!strcmp(type,"mdhd")&&curTrack>=0){
      int ver=body[0];
      int tsOff=4+(ver==1?16:8);
      if(bodyLen>=tsOff+4){
        int64_t ts=be32at(body+tsOff);
        if(ts>0)out.push_back({curTrack,ts});
      }
    }
    if(!strcmp(type,"moov")||!strcmp(type,"trak")||!strcmp(type,"mdia"))
      collectTimescales(st,off+hdrLen,boxEnd,depth+1,curTrack,out);
    if(off+boxSize<=off)return;
    off+=boxSize;
  }
}
// Duration from mfra/tfra: last entry time + one fragment
// interval (last-prev), per track, max wins. libav with
// use_mfra_for reports only the first fragment's duration,
// which would break the progress bar/seek range.
static void parseMfraDuration(LocalAvioState& st){
  if(!st.hasMfra||st.mfraSize<=16||st.mfraSize>16*1024*1024)return;
  if(st.moovOff<0||st.moovSize<=0||st.moovSize>8*1024*1024)return;
  std::vector<std::pair<int,int64_t>> scales;
  collectTimescales(st,st.moovOff,st.moovOff+st.moovSize,0,-1,scales);
  if(scales.empty())return;
  std::vector<uint8_t> buf((size_t)st.mfraSize);
  for(int64_t done=0;done<st.mfraSize;){
    int want=(int)std::min<int64_t>(1024*1024,st.mfraSize-done);
    if(!readLocalAt(st,st.mfraOff+done,buf.data()+done,want))return;
    done+=want;
  }
  int64_t off=8; // skip mfra header
  for(int iter=0;iter<64&&off+8<=st.mfraSize;iter++){
    int64_t boxSize=0; int hdrLen=8;
    uint32_t sz32=be32at(buf.data()+off);
    char type[5]; memcpy(type,buf.data()+off+4,4); type[4]=0;
    if(sz32==1){ hdrLen=16; boxSize=(int64_t)be64at(buf.data()+off+8); }
    else if(sz32==0){ boxSize=st.mfraSize-off; }
    else boxSize=sz32;
    if(boxSize<hdrLen||off+boxSize>st.mfraSize+8)break;
    if(!strcmp(type,"tfra")&&boxSize>=hdrLen+16){
      const uint8_t* b=buf.data()+off+hdrLen;
      int ver=b[0];
      int trackId=(int)be32at(b+4);
      uint32_t fields=be32at(b+8);
      int trafLen=((fields>>4)&3)+1;
      int trunLen=((fields>>2)&3)+1;
      int sampleLen=(fields&3)+1;
      uint32_t count=be32at(b+12);
      int timeLen=ver==1?8:4;
      int entryLen=timeLen*2+trafLen+trunLen+sampleLen;
      int64_t entriesOff=off+hdrLen+16;
      if(count>0&&entriesOff+(int64_t)count*entryLen<=off+boxSize){
        auto entryTime=[&](uint32_t i)->uint64_t{
          const uint8_t* e=buf.data()+entriesOff+(int64_t)i*entryLen;
          return ver==1?be64at(e):be32at(e);
        };
        uint64_t last=entryTime(count-1);
        uint64_t prev=count>=2?entryTime(count-2):last;
        for(auto& sc:scales){
          if(sc.first!=trackId||sc.second<=0)continue;
          double dur=(double)last/(double)sc.second;
          if(count>=2&&last>prev)dur+=(double)(last-prev)/(double)sc.second;
          if(dur>st.fragDurSec)st.fragDurSec=dur;
        }
      }
    }
    if(off+boxSize<=off)break;
    off+=boxSize;
  }
}

// tfdt time (seconds, earliest traf) of one moof held in buf.
// -1 when no traf/tfdt with a known timescale. Bounds-checked:
// candidate moofs found by signature scan in mdat payload must
// fail here, not read out of range.
static double parseMoofTime(const uint8_t* buf,int64_t len,
                            const std::vector<std::pair<int,int64_t>>& scales){
  if(len<16||memcmp(buf+4,"moof",4))return -1;
  double best=-1;
  int64_t off=8;
  for(int iter=0;iter<32&&off+8<=len;iter++){
    uint32_t sz32=be32at(buf+off); int hdrLen=8; int64_t boxSize=0;
    if(sz32==1){ if(off+16>len)break; hdrLen=16; boxSize=(int64_t)be64at(buf+off+8); }
    else if(sz32==0)boxSize=len-off;
    else boxSize=sz32;
    if(boxSize<hdrLen||off+boxSize>len+8)break;
    int64_t boxEnd=std::min(len,off+boxSize);
    if(!memcmp(buf+off+4,"traf",4)){
      int trackId=-1; uint64_t tfdt=0; bool haveTfdt=false;
      int64_t toff=off+hdrLen;
      for(int t=0;t<32&&toff+8<=boxEnd;t++){
        uint32_t tsz=be32at(buf+toff); int thl=8; int64_t tbox=0;
        if(tsz==1){ if(toff+16>boxEnd)break; thl=16; tbox=(int64_t)be64at(buf+toff+8); }
        else if(tsz==0)tbox=boxEnd-toff;
        else tbox=tsz;
        if(tbox<thl||toff+tbox>boxEnd+8)break;
        const uint8_t* body=buf+toff+thl;
        int64_t bodyLen=std::min(boxEnd,toff+tbox)-toff-thl;
        if(!memcmp(buf+toff+4,"tfhd",4)&&bodyLen>=8)
          trackId=(int)be32at(body+4);
        else if(!memcmp(buf+toff+4,"tfdt",4)&&bodyLen>=8){
          int ver=body[0];
          if(ver==1&&bodyLen>=12){ tfdt=be64at(body+4); haveTfdt=true; }
          else if(ver==0){ tfdt=be32at(body+4); haveTfdt=true; }
        }
        if(toff+tbox<=toff)break;
        toff+=tbox;
      }
      if(haveTfdt&&trackId>=0){
        for(auto& sc:scales){
          if(sc.first!=trackId||sc.second<=0)continue;
          double t=(double)tfdt/(double)sc.second;
          if(t>=0&&t<7.0*24*3600&&(best<0||t<best))best=t;
        }
      }
    }
    if(off+boxSize<=off)break;
    off+=boxSize;
  }
  return best;
}
// Read one moof at file offset and return its tfdt time.
static double moofTimeAt(LocalAvioState& st,int64_t moofOff,int64_t moofSize){
  int64_t want=std::min<int64_t>(moofSize,256*1024);
  if(want<16||moofOff<0||moofOff+want>st.size)return -1;
  std::vector<uint8_t> buf((size_t)want);
  if(!readLocalAt(st,moofOff,buf.data(),(int)want))return -1;
  return parseMoofTime(buf.data(),want,st.timescales);
}
// Initial duration for fragmented-no-mfra: mvhd when the muxer
// set it, else bytes/sec over the first fragments inside the
// prefetched head (walk stops at 8MB / 128 moofs, all warm).
// VBR makes this an estimate; the background index corrects
// g_durSec to exact and the cache makes it exact next open.
static void estimateFragDuration(LocalAvioState& st){
  if(st.moovOff>=0&&st.moovSize>0&&st.moovSize<=8*1024*1024)
    collectTimescales(st,st.moovOff,st.moovOff+st.moovSize,0,-1,st.timescales);
  double estDur=-1;
  if(st.firstMoofOff<0)return;
  // Box-header walk only (mdat jumped by size): 64MB reach so
  // even multi-MB fragments yield a second tfdt; stops early
  // once 2+ moofs are inside the warm head range.
  int64_t limit=std::min(st.size,st.firstMoofOff+64*1024*1024);
  int64_t off=st.firstMoofOff;
  double firstT=-1,lastT=-1; int64_t firstOff=-1,lastOff=-1; int moofs=0;
  for(int iter=0;iter<4096&&off+8<=limit;iter++){
    int64_t boxSize=0; char type[5]; int hdrLen=8;
    if(!readBoxHdr(st,off,st.size,boxSize,type,hdrLen))break;
    if(!strcmp(type,"moof")){
      double t=moofTimeAt(st,off,boxSize);
      if(t>=0){
        if(firstT<0){firstT=t;firstOff=off;}
        lastT=t;lastOff=off;moofs++;
        if(moofs>=128)break;
        if(moofs>=2&&off>st.firstMoofOff+8*1024*1024)break;
      }
    }
    if(off+boxSize<=off)break;
    off+=boxSize;
  }
  if(firstT>=0)st.firstFragSec=firstT;
  if(moofs>=2&&lastT>firstT&&lastOff>firstOff){
    double bps=(double)(lastOff-firstOff)/(lastT-firstT);
    st.fragIntervalSec=(lastT-firstT)/(moofs-1);
    if(bps>0)estDur=firstT+(double)(st.size-firstOff)/bps;
  }
  // mvhd wins when plausible vs the bitrate estimate (some
  // muxers write a bogus mvhd); estimate otherwise.
  if(st.mvhdDurSec>0&&(estDur<=0||st.mvhdDurSec>estDur*0.5))
    st.fragDurSec=st.mvhdDurSec;
  else if(estDur>0)st.fragDurSec=estDur;
}
// --- Background fragment index + on-disk cache ---
// One current file at a time (single player). Entries are
// (tfdt seconds, moof file offset). The walk reads only box
// headers + moof heads on its own handle, below-normal
// priority, throttled; partial entries already serve seeks
// that land inside the walked range, estimate+sync-scan
// serves the rest. Cache file lives in the data dir
// (uninstall keeps it with history/remarks) keyed by
// path+size+mtime, so a replaced file never reuses an index.
struct FragIndexState{
  std::mutex m;
  std::string key;
  std::vector<std::pair<double,int64_t>> entries;
  int64_t nextOff=-1;
  double exactDur=-1;
  bool complete=false, running=false, prewarm=false;
  // Cache dir a prewarm request asked for when it joined an
  // already-running walk (the walk captured its own dir).
  std::string prewarmCacheDir;
  long long token=0;
};
static FragIndexState g_fragIdx;
static std::string fragIndexKey(const LocalAvioState& st){
  char b[64];snprintf(b,sizeof b,"|%lld|%lld",(long long)st.size,(long long)st.mtime);
  return st.pathUtf8+b;
}
static std::wstring utf8ToWide(const std::string& u){
  int n=MultiByteToWideChar(CP_UTF8,0,u.c_str(),-1,nullptr,0);
  if(n<=0)return std::wstring();
  std::wstring w((size_t)n,L'\0');
  MultiByteToWideChar(CP_UTF8,0,u.c_str(),-1,w.data(),n);
  w.resize((size_t)n-1); return w;
}
static std::wstring fragCachePath(const LocalAvioState& st){
  if(st.cacheDir.empty())return std::wstring();
  uint64_t h=1469598103934665603ULL;
  for(unsigned char c:st.pathUtf8){ h^=c; h*=1099511628211ULL; }
  char name[40];snprintf(name,sizeof name,"\\frag-index\\%016llx.idx",(unsigned long long)h);
  return utf8ToWide(st.cacheDir+name);
}
static bool loadFragCache(LocalAvioState& st){
  std::wstring wp=fragCachePath(st);
  if(wp.empty())return false;
  HANDLE h=CreateFileW(wp.c_str(),GENERIC_READ,FILE_SHARE_READ,nullptr,
                       OPEN_EXISTING,FILE_ATTRIBUTE_NORMAL,nullptr);
  if(h==INVALID_HANDLE_VALUE)return false;
  LARGE_INTEGER sz; int64_t fsz=GetFileSizeEx(h,&sz)?(int64_t)sz.QuadPart:0;
  std::vector<uint8_t> buf;
  bool ok=false;
  if(fsz>=32&&fsz<=64*1024*1024){
    buf.resize((size_t)fsz); DWORD got=0;
    ok=ReadFile(h,buf.data(),(DWORD)fsz,&got,nullptr)&&got==(DWORD)fsz;
  }
  CloseHandle(h);
  if(!ok||memcmp(buf.data(),"TYTFRAG1",8))return false;
  int64_t off=8;
  auto rd64=[&]()->int64_t{ int64_t v=0; if(off+8<=fsz)memcpy(&v,buf.data()+off,8); off+=8; return v; };
  int64_t csize=rd64(), cmtime=rd64();
  double exactDur; { int64_t bits=rd64(); memcpy(&exactDur,&bits,8); }
  int64_t pathLen=rd64();
  if(csize!=st.size||cmtime!=st.mtime||pathLen<0||pathLen>65536||
     off+pathLen+8>fsz)return false;
  if(st.pathUtf8.compare(0,std::string::npos,(const char*)buf.data()+off,(size_t)pathLen))return false;
  off+=pathLen;
  int64_t count=rd64();
  if(count<0||count>1000000||off+count*16>fsz||exactDur<=0)return false;
  std::vector<std::pair<double,int64_t>> entries;
  entries.reserve((size_t)count);
  for(int64_t i=0;i<count;i++){
    double t; int64_t bits=rd64(); memcpy(&t,&bits,8);
    int64_t o=rd64();
    if(t<0||o<0||o>=st.size)return false;
    if(!entries.empty()&&(t<entries.back().first||o<=entries.back().second))return false;
    entries.push_back({t,o});
  }
  {
    std::lock_guard<std::mutex>lk(g_fragIdx.m);
    g_fragIdx.key=fragIndexKey(st);
    g_fragIdx.entries=entries;
    g_fragIdx.nextOff=st.size;
    g_fragIdx.exactDur=exactDur;
    g_fragIdx.complete=true;
  }
  st.fragDurSec=exactDur; st.fragDurExact=true;
  char b[192];snprintf(b,sizeof b,"frag index cache hit entries=%lld dur=%.3f",
    (long long)count,exactDur);out(b);
  return true;
}
// CreateDirectoryW does not create parents: when the cache
// dir itself does not exist yet (CI harness passes a fresh
// tmp dir; a first-run data dir may not exist either), the
// single CreateDirectoryW(cacheDir\frag-index) fails and the
// cache silently never lands -- second open then rescans
// (CI run 52730733430: index done cache=1, no cache hit).
// Create every component; existing components are fine.
static bool ensureDirRecursive(const std::wstring& dir){
  if(dir.empty())return false;
  std::wstring cur;
  size_t i=0;
  // Keep drive ("C:\") / UNC ("\\srv\share\") roots intact:
  // start creating after the root separator.
  if(dir.size()>=3&&dir[1]==L':'&&(dir[2]==L'\\'||dir[2]==L'/'))i=3;
  else if(dir.size()>=2&&dir[0]==L'\\'&&dir[1]==L'\\'){
    size_t s1=dir.find(L'\\',2);
    size_t s2=s1==std::wstring::npos?s1:dir.find(L'\\',s1+1);
    i=s2==std::wstring::npos?dir.size():s2+1;
  }
  for(;i<=dir.size();i++){
    if(i==dir.size()||dir[i]==L'\\'||dir[i]==L'/'){
      if(i>0){
        cur=dir.substr(0,i);
        if(!CreateDirectoryW(cur.c_str(),nullptr)&&
           GetLastError()!=ERROR_ALREADY_EXISTS)return false;
      }
    }
  }
  return true;
}
static bool saveFragCache(const std::string& cacheDir,const std::string& path,
                          int64_t size,int64_t mtime,double exactDur,
                          const std::vector<std::pair<double,int64_t>>& entries){
  if(cacheDir.empty()||entries.empty())return false;
  LocalAvioState tmp; tmp.cacheDir=cacheDir; tmp.pathUtf8=path;
  std::wstring wp=fragCachePath(tmp);
  if(wp.empty())return false;
  std::wstring dir=utf8ToWide(cacheDir+"\\frag-index");
  if(!ensureDirRecursive(dir)){
    char b[160];snprintf(b,sizeof b,
      "frag index cache save failed stage=mkdir err=%lu",
      (unsigned long)GetLastError());out(b);
    return false;
  }
  std::wstring wtmp=wp+L".tmp";
  HANDLE h=CreateFileW(wtmp.c_str(),GENERIC_WRITE,0,nullptr,CREATE_ALWAYS,
                       FILE_ATTRIBUTE_NORMAL,nullptr);
  if(h==INVALID_HANDLE_VALUE){
    char b[160];snprintf(b,sizeof b,
      "frag index cache save failed stage=create err=%lu",
      (unsigned long)GetLastError());out(b);
    return false;
  }
  std::vector<uint8_t> buf;
  auto put=[&](const void* p,size_t n){ const uint8_t* c=(const uint8_t*)p; buf.insert(buf.end(),c,c+n); };
  auto put64=[&](int64_t v){ put(&v,8); };
  put("TYTFRAG1",8); put64(size); put64(mtime);
  { int64_t bits; memcpy(&bits,&exactDur,8); put64(bits); }
  put64((int64_t)path.size()); put(path.data(),path.size());
  put64((int64_t)entries.size());
  for(auto& e:entries){ int64_t bits; memcpy(&bits,&e.first,8); put64(bits); put64(e.second); }
  DWORD wrote=0;
  bool ok=WriteFile(h,buf.data(),(DWORD)buf.size(),&wrote,nullptr)&&wrote==buf.size();
  DWORD werr=ok?0:GetLastError();
  CloseHandle(h);
  if(ok)ok=MoveFileExW(wtmp.c_str(),wp.c_str(),MOVEFILE_REPLACE_EXISTING)!=0;
  if(!ok){
    DeleteFileW(wtmp.c_str());
    char b[160];snprintf(b,sizeof b,
      "frag index cache save failed stage=write err=%lu",
      (unsigned long)(werr?werr:GetLastError()));out(b);
  }
  return ok;
}
// Indexer yield gate. Returns false when the walk must abort
// (superseded token, quit, or the user moved to another file).
// Waits, in order: first frame of the current run of this
// file, then a 3s grace so demux builds its stock, then
// whenever the foreground queues run low (video <24 packets
// ~1s, audio-only <45) until they refill. Paused or EOF
// playback reads nothing, so no yield then. A splice seek
// reopens the same path under a new gen: adopt it (curUrl
// still this path) instead of aborting with nobody to restart.
static bool fragIndexerYield(const std::string& key,long long token,
                             const std::string& path,bool deferStart,
                             bool prewarm=false){
  auto alive=[&]{
    if(g_quit.load())return false;
    { std::lock_guard<std::mutex>lk(g_fragIdx.m);
      if(g_fragIdx.token!=token||g_fragIdx.key!=key)return false; }
    if(prewarm)return true; // idle prewarm: not tied to curUrl
    std::lock_guard<std::mutex>lk(g_curMtx);
    return g_curUrl==path;
  };
  auto curUrlSet=[&]{
    std::lock_guard<std::mutex>lk(g_curMtx); return !g_curUrl.empty(); };
  if(deferStart&&!prewarm){
    out("frag index deferred until first frame + grace");
    while(alive()){
      int gen=g_gen.load();
      if(g_firstFrameGen.load()==gen&&
         av_gettime()-g_firstFrameAtUs.load()>=3000000)break;
      Sleep(50);
    }
    if(!alive())return false;
    char b[160];snprintf(b,sizeof b,
      "frag index start afterFirstFrameMs=%lld",
      (long long)((av_gettime()-g_firstFrameAtUs.load())/1000));out(b);
    return true;
  }
  if(deferStart&&prewarm){
    // Idle playlist prewarm: start only when no startup is in
    // flight (a load whose first frame has not landed yet).
    while(alive()&&curUrlSet()&&g_firstFrameGen.load()!=g_gen.load()&&
          !g_healthEof.load())
      Sleep(100);
    if(!alive())return false;
    out("frag index prewarm start (idle, lowest priority)");
    return true;
  }
  bool yielded=false;
  while(alive()){
    int gen=g_gen.load();
    bool healthCurrent=g_healthGen.load()==gen;
    if(g_paused.load()||g_healthEof.load())break;
    if(!healthCurrent){
      // A new run (splice seek reopen of this same file, or a
      // fresh load) has not published queue health yet: its
      // startup owns the disk. The old code broke out here and
      // the indexer ran free through the reopen startup --
      // splice firstFrameMs~2000 in the user log. Wait until
      // health is current, then apply the queue-low rule.
      if(!prewarm||(curUrlSet()&&g_firstFrameGen.load()!=gen)){
        if(!yielded){ yielded=true;
          out("frag index yield startup-in-flight"); }
        Sleep(100); continue;
      }
      break; // prewarm + no startup in flight: free to walk
    }
    long long vq=g_healthVq.load(), aq=g_healthAq.load();
    bool low=g_healthHasVideo.load()?vq<24:aq<45;
    if(!low)break;
    if(!yielded){ yielded=true;
      char b[128];snprintf(b,sizeof b,
        "frag index yield vq=%lld aq=%lld",vq,aq);out(b); }
    Sleep(100);
    // Refill hysteresis: resume only once stock is healthy,
    // not the instant one packet lands.
    while(alive()&&!g_paused.load()&&!g_healthEof.load()&&
          g_healthGen.load()==g_gen.load()&&
          (g_healthHasVideo.load()?g_healthVq.load()<48
                                  :g_healthAq.load()<90))
      Sleep(100);
    break;
  }
  if(yielded&&alive()){
    char b[128];snprintf(b,sizeof b,"frag index resume vq=%lld aq=%lld",
      g_healthVq.load(),g_healthAq.load());out(b);
  }
  return alive();
}
static void startFragIndexer(const LocalAvioState& st,bool prewarm=false){
  if(!st.fragNoMfra()||st.firstMoofOff<0||st.pathUtf8.empty()){
    // A prewarm request must always answer with a done/skip
    // line or the controller queue stalls on this file.
    if(prewarm)out("frag index prewarm skip no-moof");
    return;
  }
  std::string key=fragIndexKey(st);
  long long token=0; int64_t startOff=st.firstMoofOff;
  bool doneFromMemory=false, joinedRunning=false;
  std::vector<std::pair<double,int64_t>> memEntries;
  double memDur=-1;
  {
    std::lock_guard<std::mutex>lk(g_fragIdx.m);
    if(g_fragIdx.key==key&&g_fragIdx.complete&&
       !g_fragIdx.entries.empty()&&g_fragIdx.exactDur>0){
      if(!prewarm)return; // playback already has the index
      // Already indexed in memory (just played, or cache was
      // loaded): the old code returned silently, so prewarm
      // never saved into the requested cache dir and never
      // logged done -- CI 53136014671 timed out waiting for
      // 'frag index done ... prewarm=1'. Persist the in-memory
      // index to the requested dir and answer done.
      memEntries=g_fragIdx.entries; memDur=g_fragIdx.exactDur;
      doneFromMemory=true;
    }else if(g_fragIdx.key==key&&g_fragIdx.running){
      // Walk already running for this file: a prewarm request
      // joins it (done line reports prewarm=1, cache also
      // saved to the prewarm dir) instead of vanishing.
      if(prewarm){
        g_fragIdx.prewarm=true;
        if(!st.cacheDir.empty())g_fragIdx.prewarmCacheDir=st.cacheDir;
        joinedRunning=true;
      }
      // (joinedRunning log emitted after the lock below)
      if(!joinedRunning)return;
    }else{
      if(g_fragIdx.key==key&&!g_fragIdx.complete)
        startOff=g_fragIdx.nextOff>0?g_fragIdx.nextOff:st.firstMoofOff;
      else{
        g_fragIdx.key=key; g_fragIdx.entries.clear();
        g_fragIdx.nextOff=startOff; g_fragIdx.exactDur=-1;
        g_fragIdx.complete=false;
      }
      g_fragIdx.running=true; g_fragIdx.prewarm=prewarm;
      g_fragIdx.prewarmCacheDir=prewarm?st.cacheDir:std::string();
      token=++g_fragIdx.token;
    }
  }
  if(joinedRunning){ out("frag index prewarm join running"); return; }
  if(doneFromMemory){
    bool saved=saveFragCache(st.cacheDir,st.pathUtf8,st.size,st.mtime,
                             memDur,memEntries);
    bool current=false;
    { std::lock_guard<std::mutex>lk(g_curMtx); current=(g_curUrl==st.pathUtf8); }
    char b[256];snprintf(b,sizeof b,
      "frag index done entries=%zu dur=%.3f ms=0 current=%d cache=%d prewarm=1",
      memEntries.size(),memDur,current?1:0,saved?1:0);out(b);
    return;
  }
  std::string path=st.pathUtf8, cacheDir=st.cacheDir;
  int64_t size=st.size, mtime=st.mtime;
  auto scales=st.timescales;
  double intervalEst=st.fragIntervalSec;
  std::thread([key,token,startOff,path,cacheDir,size,mtime,scales,intervalEst,prewarm]{
    SetThreadPriority(GetCurrentThread(),THREAD_PRIORITY_LOWEST);
    // A prewarm walk must always answer done/skip (unless it
    // was superseded, where the controller requeues the file):
    // a silent exit stalls the prewarm queue on this file.
    auto answerPrewarmSkip=[&](const char* reason){
      bool mine=false, effPrewarm=false;
      { std::lock_guard<std::mutex>lk(g_fragIdx.m);
        mine=g_fragIdx.token==token&&g_fragIdx.key==key;
        effPrewarm=g_fragIdx.prewarm; }
      if(mine&&effPrewarm){
        char b[160];snprintf(b,sizeof b,
          "frag index prewarm skip %s",reason);out(b);
      }
    };
    // Never compete with startup: first frame + 3s grace
    // before the first header read (see fragIndexerYield).
    if(!fragIndexerYield(key,token,path,true,prewarm)){
      { std::lock_guard<std::mutex>lk(g_fragIdx.m);
        if(g_fragIdx.token==token)g_fragIdx.running=false; }
      answerPrewarmSkip("aborted");
      return;
    }
    auto t0=av_gettime();
    std::wstring wp=utf8ToWide(path);
    HANDLE h=CreateFileW(wp.c_str(),GENERIC_READ,
      FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE,nullptr,OPEN_EXISTING,
      FILE_ATTRIBUTE_NORMAL|FILE_FLAG_RANDOM_ACCESS,nullptr);
    if(h==INVALID_HANDLE_VALUE){
      { std::lock_guard<std::mutex>lk(g_fragIdx.m);
        if(g_fragIdx.token==token)g_fragIdx.running=false; }
      answerPrewarmSkip("open-failed");
      return;
    }
    // Background IO priority: foreground demux reads win the
    // disk queue even between yield checks.
    { FILE_IO_PRIORITY_HINT_INFO iphi; iphi.PriorityHint=IoPriorityHintLow;
      SetFileInformationByHandle(h,FileIoPriorityHintInfo,&iphi,sizeof iphi); }
    auto readAt=[&](int64_t off,uint8_t* buf,int n)->bool{
      LARGE_INTEGER d; d.QuadPart=off;
      if(!SetFilePointerEx(h,d,nullptr,FILE_BEGIN))return false;
      DWORD got=0;
      return ReadFile(h,buf,(DWORD)n,&got,nullptr)&&got==(DWORD)n;
    };
    int64_t off=startOff; long long boxes=0; bool aborted=false;
    std::vector<std::pair<double,int64_t>> batch;
    while(off+8<=size){
      { std::lock_guard<std::mutex>lk(g_fragIdx.m);
        if(g_fragIdx.token!=token||g_fragIdx.key!=key){aborted=true;break;} }
      if(g_quit.load()){aborted=true;break;}
      // Yield the disk whenever foreground stock runs low.
      if(boxes%4==0&&!fragIndexerYield(key,token,path,false,prewarm)){
        aborted=true;break; }
      uint8_t hdr[16];
      if(!readAt(off,hdr,16))break;
      uint32_t sz32=be32at(hdr); int hdrLen=8; int64_t boxSize=0;
      if(sz32==1){ hdrLen=16; boxSize=(int64_t)be64at(hdr+8); }
      else if(sz32==0)boxSize=size-off;
      else boxSize=sz32;
      char type[5]; memcpy(type,hdr+4,4); type[4]=0;
      if(boxSize<hdrLen||off+boxSize>size+8)break;
      if(!strcmp(type,"moof")){
        int64_t want=std::min<int64_t>(boxSize,256*1024);
        std::vector<uint8_t> buf((size_t)want);
        double t=readAt(off,buf.data(),(int)want)
          ? parseMoofTime(buf.data(),want,scales) : -1;
        if(t>=0)batch.push_back({t,off});
      }else if(strcmp(type,"mdat")&&strcmp(type,"free")&&strcmp(type,"styp")&&
               strcmp(type,"sidx")&&strcmp(type,"mfra")&&strcmp(type,"uuid")&&
               strcmp(type,"skip")&&strcmp(type,"wide")){
        break; // not a fragment sequence anymore: stop, keep partial
      }
      off+=boxSize; boxes++;
      if(batch.size()>=32||boxes%256==0){
        std::lock_guard<std::mutex>lk(g_fragIdx.m);
        if(g_fragIdx.token==token&&g_fragIdx.key==key){
          for(auto& e:batch)
            if(g_fragIdx.entries.empty()||e.second>g_fragIdx.entries.back().second)
              g_fragIdx.entries.push_back(e);
          g_fragIdx.nextOff=off;
        }
        batch.clear();
      }
      // Throttle: indexing must never drag playback. Cold
      // header faults dominate anyway; this caps CPU/IO burst
      // rate on warm disks.
      if(boxes%8==0)Sleep(1);
    }
    CloseHandle(h);
    std::vector<std::pair<double,int64_t>> entries;
    double exactDur=-1; bool done=false;
    bool effPrewarm=prewarm; std::string pendingDir;
    {
      std::lock_guard<std::mutex>lk(g_fragIdx.m);
      if(g_fragIdx.token==token&&g_fragIdx.key==key){
        // A prewarm request may have joined this walk after
        // it started; its done line/cache dir count too.
        effPrewarm=g_fragIdx.prewarm;
        pendingDir=g_fragIdx.prewarmCacheDir;
        g_fragIdx.prewarmCacheDir.clear();
        for(auto& e:batch)
          if(g_fragIdx.entries.empty()||e.second>g_fragIdx.entries.back().second)
            g_fragIdx.entries.push_back(e);
        g_fragIdx.nextOff=off;
        g_fragIdx.running=false;
        if(!aborted&&off+8>size&&!g_fragIdx.entries.empty()){
          entries=g_fragIdx.entries;
          double lastT=entries.back().first;
          double interval=intervalEst;
          if(entries.size()>=2){
            size_t n=std::min<size_t>(entries.size()-1,10);
            interval=(lastT-entries[entries.size()-1-n].first)/(double)n;
          }
          exactDur=lastT+(interval>0?interval:0);
          g_fragIdx.exactDur=exactDur;
          g_fragIdx.complete=true;
          done=true;
        }
      }
    }
    if(done){
      // cache= reports the actual save result, not merely
      // "cacheDir was passed" (that hid the mkdir failure).
      bool saved=saveFragCache(cacheDir,path,size,mtime,exactDur,entries);
      if(!pendingDir.empty()&&pendingDir!=cacheDir)
        saved=saveFragCache(pendingDir,path,size,mtime,exactDur,entries)&&saved;
      bool current=false;
      { std::lock_guard<std::mutex>lk(g_curMtx); current=(g_curUrl==path); }
      if(current)g_durSec=exactDur;
      char b[256];snprintf(b,sizeof b,
        "frag index done entries=%zu dur=%.3f ms=%lld current=%d cache=%d prewarm=%d",
        entries.size(),exactDur,(long long)((av_gettime()-t0)/1000),
        current?1:0,saved?1:0,effPrewarm?1:0);out(b);
    }else{
      // Walk broke early (unknown box/read error) or aborted:
      // partial entries stay for seeks, but a prewarm queue
      // waiting on this file must be released with a skip.
      answerPrewarmSkip(aborted?"aborted":"incomplete");
    }
  }).detach();
}
// Seek target -> moof offset for fragmented-no-mfra. Index
// (cache/background partial) first; else estimate the byte
// offset from estimated duration and sync-scan a 2MB window
// for validated moof candidates, adjusting by their tfdt
// times (a few sequential window reads, never a full scan).
static bool resolveFragSeek(LocalAvioState& st,double targetSec){
  if(st.firstMoofOff<0||targetSec<=0)return false;
  {
    std::lock_guard<std::mutex>lk(g_fragIdx.m);
    if(g_fragIdx.key==fragIndexKey(st)&&!g_fragIdx.entries.empty()){
      auto& es=g_fragIdx.entries;
      if(g_fragIdx.complete||es.back().first>=targetSec){
        const std::pair<double,int64_t>* best=nullptr;
        for(auto& e:es)
          if(e.first<=targetSec&&(!best||e.first>best->first))best=&e;
        if(best){
          st.spliceOff=best->second; st.spliceBaseSec=best->first;
          char b[192];snprintf(b,sizeof b,
            "frag seek index target=%.3f moofOff=%lld base=%.3f complete=%d",
            targetSec,(long long)st.spliceOff,st.spliceBaseSec,
            g_fragIdx.complete?1:0);out(b);
          return true;
        }
      }
    }
  }
  double dur=st.fragDurSec;
  if(dur<=0)return false;
  double bps=(double)st.size/dur;
  int64_t estOff=st.firstMoofOff+
    (int64_t)((targetSec/dur)*(double)(st.size-st.firstMoofOff));
  estOff=std::max(st.firstMoofOff,std::min(estOff,st.size-1));
  double acceptTol=std::max(4.0,st.fragIntervalSec*2);
  std::pair<double,int64_t> best{-1,-1}, firstAfter{-1,-1};
  const int64_t kWin=2*1024*1024;
  for(int probe=0;probe<8;probe++){
    int64_t winOff=std::max(st.firstMoofOff,estOff-kWin/2);
    int64_t winLen=std::min(kWin,st.size-winOff);
    if(winLen<64)break;
    std::vector<uint8_t> buf((size_t)winLen);
    int64_t done=0;
    while(done<winLen){
      int want=(int)std::min<int64_t>(1024*1024,winLen-done);
      if(!readLocalAt(st,winOff+done,buf.data()+done,want))break;
      done+=want;
    }
    if(done<64)break;
    double probeMinT=-1,probeMaxT=-1;
    for(int64_t i=4;i+8<=done;i++){
      if(memcmp(buf.data()+i,"moof",4))continue;
      int64_t candOff=winOff+i-4;
      if(candOff<st.firstMoofOff)continue;
      int64_t boxSize=be32at(buf.data()+i-4);
      if(boxSize<32||boxSize>64*1024*1024||candOff+boxSize>st.size)continue;
      // i points at "moof"; the mfhd child box follows the
      // 8-byte moof header, so its type sits at i+8 (size at
      // i+4). Checking i+12 compared against mfhd's
      // version/flags and rejected every real candidate:
      // estimate seek silently fell back to from-start,
      // masked while the indexer finished before any seek
      // and exposed once indexing deferred past first frame
      // (CI 53130358714: splice seek never landed).
      if(i+12>done||memcmp(buf.data()+i+8,"mfhd",4))continue;
      double t=moofTimeAt(st,candOff,boxSize);
      if(t<0)continue;
      // Following box must be a fragment-sequence box (or EOF):
      // kills 'moof' byte patterns inside mdat payload.
      if(candOff+boxSize<st.size){
        int64_t nbs=0; char ntype[5]; int nhl=8;
        if(!readBoxHdr(st,candOff+boxSize,st.size,nbs,ntype,nhl))continue;
        if(strcmp(ntype,"mdat")&&strcmp(ntype,"moof")&&strcmp(ntype,"styp")&&
           strcmp(ntype,"sidx")&&strcmp(ntype,"free")&&strcmp(ntype,"mfra"))
          continue;
      }
      if(probeMinT<0||t<probeMinT)probeMinT=t;
      if(t>probeMaxT)probeMaxT=t;
      if(t<=targetSec&&(best.first<0||t>best.first))best={t,candOff};
      if(t>targetSec&&(firstAfter.first<0||t<firstAfter.first))firstAfter={t,candOff};
      i+=boxSize-5; // next candidate cannot start inside this moof header area scan step
    }
    if(best.first>=0&&targetSec-best.first<=acceptTol)break;
    if(probeMinT<0){ estOff+=kWin; if(estOff>=st.size)break; continue; }
    if(probeMinT>targetSec){
      if(winOff<=st.firstMoofOff)break; // already at first fragment
      estOff-=(int64_t)((probeMinT-targetSec)*bps)+kWin/2;
      if(estOff<st.firstMoofOff)estOff=st.firstMoofOff;
    }else if(best.first>=0){
      estOff+=(int64_t)((targetSec-best.first)*bps);
      if(estOff>=st.size)break;
    }else break;
  }
  std::pair<double,int64_t> pick=best.first>=0?best:firstAfter;
  if(pick.second<0)return false;
  st.spliceOff=pick.second; st.spliceBaseSec=pick.first;
  char b[224];snprintf(b,sizeof b,
    "frag seek estimate target=%.3f moofOff=%lld base=%.3f estDur=%.3f",
    targetSec,(long long)st.spliceOff,st.spliceBaseSec,dur);out(b);
  return true;
}
// Locate moov (+ fragmented/mfra) by top-level box walk, then
// sequentially prefetch head (4MB: probe + first packets;
// covers faststart moov) + tail moov (cap 192MB) + mfra +
// early moofs (cap 64MB), synchronously, before open_input.
// Total prefetch is bounded and logged, never the whole file.
// Non-ISO-BMFF files return with moovOff=-1 (head only).
static void prefetchLocalOpen(LocalAvioState& st){
  if(st.size<=1024*1024)return;
  auto t0=av_gettime();
  std::vector<std::pair<int64_t,int64_t>> moofs;
  int64_t off=0;
  bool sawMoof=false;
  for(int iter=0;iter<64&&off+8<=st.size;iter++){
    int64_t boxSize=0; char type[5]; int hdrLen=8;
    if(!readBoxHdr(st,off,st.size,boxSize,type,hdrLen))break;
    if(iter==0&&strcmp(type,"ftyp")&&strcmp(type,"styp")&&strcmp(type,"free")&&
       strcmp(type,"skip")&&strcmp(type,"mdat")&&strcmp(type,"moov")&&
       strcmp(type,"wide")&&strcmp(type,"pnot")&&strcmp(type,"moof")&&
       strcmp(type,"sidx")&&strcmp(type,"uuid"))
      break; // not ISO-BMFF: head prefetch only
    int64_t avail=std::min(boxSize,st.size-off);
    if(iter<12){
      char item[64];
      snprintf(item,sizeof item,"%s%s@%lld+%lld",st.boxList.empty()?"":",",
               type,(long long)off,(long long)avail);
      st.boxList+=item;
    }
    if(!strcmp(type,"moov")&&st.moovOff<0){ st.moovOff=off; st.moovSize=avail; }
    if(!strcmp(type,"moof")){
      sawMoof=true;
      if(st.firstMoofOff<0)st.firstMoofOff=off;
      if(moofs.size()<32)moofs.push_back({off,avail});
      // Small head moov + moof = fragmented: stop walking --
      // thousands more moof headers cold would fault exactly
      // like the demuxer scan this prefetch exists to avoid.
      if(st.moovOff>=0&&st.moovSize<1024*1024){ st.fragmented=true; break; }
    }
    if(off+boxSize<=off)break;
    off+=boxSize;
    if(off>=st.size)break;
  }
  if(sawMoof&&st.moovOff>=0&&st.moovSize<1024*1024)st.fragmented=true;
  if(st.fragmented){
    // mfra index at EOF, mfro trailer (16B) carries its size.
    uint8_t tail[16];
    if(st.size>=16&&readLocalAt(st,st.size-16,tail,16)&&
       !memcmp(tail+4,"mfro",4)){
      int64_t mfraSize=be32at(tail+12);
      if(mfraSize>=16&&mfraSize<=256*1024*1024&&mfraSize<=st.size){
        int64_t mfraOff=st.size-mfraSize;
        int64_t bs=0; char type[5]; int hl=8;
        if(readBoxHdr(st,mfraOff,st.size,bs,type,hl)&&!strcmp(type,"mfra")){
          st.hasMfra=true; st.mfraOff=mfraOff; st.mfraSize=mfraSize;
          parseMfraDuration(st);
        }
      }
    }
  }
  if(st.fragNoMfra())estimateFragDuration(st);
  // True first-fragment prefetch: walk moof+mdat of the first
  // fragment and touch the WHOLE range synchronously (page
  // touch, not just PrefetchVirtualMemory which is async and
  // may not have landed -- prefetchMs=1 in user logs while
  // first frame still waited seconds). Head touch extends to
  // the first fragment end, capped 16MB, so demux/decode of
  // fragment 1 never faults cold mid-startup.
  if(st.fragmented&&st.firstMoofOff>=0){
    int64_t off=st.firstMoofOff;
    for(int i=0;i<4&&off+8<=st.size;i++){
      int64_t bs=0; char tp[5]; int hl=8;
      if(!readBoxHdr(st,off,st.size,bs,tp,hl))break;
      off+=bs;
      if(i>0&&!strcmp(tp,"mdat"))break;
      if(!strcmp(tp,"moof")&&i>0){off-=bs;break;}
    }
    st.firstFragEnd=off;
  }
  int64_t kHead=4*1024*1024;
  if(st.firstFragEnd>kHead)
    kHead=std::min<int64_t>(st.firstFragEnd,16*1024*1024);
  st.prefetchBytes+=prefetchLocalRange(st,0,kHead,true);
  if(st.moovOff>=kHead){ // faststart moov already in head range
    st.prefetchBytes+=prefetchLocalRange(st,st.moovOff,
      std::min<int64_t>(st.moovSize,192*1024*1024),true);
  }
  if(st.hasMfra){
    st.prefetchBytes+=prefetchLocalRange(st,st.mfraOff,
      std::min<int64_t>(st.mfraSize,192*1024*1024),true);
  }
  int64_t moofBudget=64*1024*1024;
  for(auto& m:moofs){
    if(moofBudget<=0)break;
    if(m.first<kHead)continue;
    int64_t n=prefetchLocalRange(st,m.first,std::min(m.second,moofBudget),true);
    st.prefetchBytes+=n; moofBudget-=n;
  }
  st.prefetchMs=(av_gettime()-t0)/1000;
}
static int localAvioRead(void* opaque,uint8_t* buf,int bufSize){
  auto* st=(LocalAvioState*)opaque;
  if(localAvioInterrupted(st))return AVERROR_EXIT;
  // st->pos is VIRTUAL (splice mapping for fragmented-no-mfra
  // seek); fileOff is where bytes actually come from. Reads
  // never cross the splice seam in one call.
  int64_t fileOff=st->virtualToFile(st->pos);
  const bool trackStats=!st->statsFrozen;
  const int64_t readT0=trackStats?av_gettime():0;
  auto noteRead=[&](int n){
    if(!trackStats||n<=0)return;
    st->avioReads++; st->avioBytes+=n;
    if(st->prevReadEnd>=0&&llabs(fileOff-st->prevReadEnd)>64*1024)st->avioJumpReads++;
    if(st->avioMinOff<0||fileOff<st->avioMinOff)st->avioMinOff=fileOff;
    if(fileOff+n>st->avioMaxOff)st->avioMaxOff=fileOff+n;
    int64_t ms=(av_gettime()-readT0)/1000;
    if(ms>st->avioMaxReadMs){st->avioMaxReadMs=ms;st->avioMaxReadOff=fileOff;}
  };
  if(st->spliceOff>0&&st->pos<st->firstMoofOff)
    bufSize=(int)std::min<int64_t>(bufSize,st->firstMoofOff-st->pos);
  // Jump read outside the prefetched head/moov ranges (mkv
  // cues at tail, user seek): issue a 1MB OS prefetch ahead so
  // the following scattered faults become sequential page-in.
  // API-only (no touch) so the demuxer never blocks here;
  // capped total, sequential playback reads never trigger it.
  if(st->view&&st->prevReadEnd>=0&&llabs(fileOff-st->prevReadEnd)>64*1024&&
     st->jumpPrefetchBytes<128*1024*1024&&
     !(st->moovOff>=0&&fileOff>=st->moovOff&&fileOff<st->moovOff+st->moovSize)&&
     fileOff>=4*1024*1024){
    st->jumpPrefetchBytes+=prefetchLocalRange(*st,fileOff,1024*1024,false);
  }
  if(st->view){
    if(fileOff>=st->size)return AVERROR_EOF;
    int64_t avail=st->size-fileOff;
    int n=(int)std::min<int64_t>(bufSize,avail);
    if(!sehMemcpy(buf,st->view+fileOff,(size_t)n))return AVERROR_EOF;
    noteRead(n);
    st->pos+=n; st->bytesRead+=n; st->prevReadEnd=fileOff+n;
    return n;
  }
  if(fileOff!=st->prevReadEnd){
    LARGE_INTEGER dist; dist.QuadPart=fileOff;
    if(!SetFilePointerEx(st->h,dist,nullptr,FILE_BEGIN))return AVERROR(EIO);
  }
  DWORD got=0;
  if(!ReadFile(st->h,buf,(DWORD)bufSize,&got,nullptr)){
    return GetLastError()==ERROR_HANDLE_EOF?AVERROR_EOF:AVERROR(EIO);
  }
  noteRead((int)got);
  st->bytesRead+=got; st->pos+=got; st->prevReadEnd=fileOff+got;
  return got==0?AVERROR_EOF:(int)got;
}
static int64_t localAvioSeek(void* opaque,int64_t offset,int whence){
  auto* st=(LocalAvioState*)opaque;
  if(whence==AVSEEK_SIZE){ st->querySeekCount++;
    int64_t vs=st->virtualSize();
    return vs>0?vs:-1; }
  if(localAvioInterrupted(st))return -1;
  int w=whence&~AVSEEK_FORCE;
  int64_t base=0;
  if(w==SEEK_SET)base=0;
  else if(w==SEEK_CUR)base=st->pos;
  else if(w==SEEK_END)base=st->virtualSize();
  else return -1;
  int64_t np=base+offset;
  if(np<0)return -1;
  // Distinguish true jumps from tell/same-position queries:
  // seekCount=3544 in the user log mixed both; realSeek is
  // the random-fault count that actually costs cold time.
  if(np==st->pos)st->querySeekCount++; else st->realSeekCount++;
  st->seekCount++;
  // Virtual position only; the read path maps to file offset
  // (splice seam included) and repositions the handle there.
  st->pos=np; return np;
}
static void closeLocalAvio(LocalAvioState& st){
  if(st.view){UnmapViewOfFile(st.view);st.view=nullptr;}
  if(st.mapping){CloseHandle(st.mapping);st.mapping=nullptr;}
  if(st.h){CloseHandle(st.h);st.h=nullptr;}
  st.mmap=false;
}
static bool openLocalAvio(const std::string& pathUtf8,LocalAvioState& st,AVIOContext** outPb,double seekSec=0,const std::string& cacheDir=""){
  *outPb=nullptr;
  int wlen=MultiByteToWideChar(CP_UTF8,0,pathUtf8.c_str(),-1,nullptr,0);
  if(wlen<=0)return false;
  std::wstring wpath((size_t)wlen,L'\0');
  if(!MultiByteToWideChar(CP_UTF8,0,pathUtf8.c_str(),-1,wpath.data(),wlen))return false;
  HANDLE h=CreateFileW(wpath.c_str(),GENERIC_READ,
    FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE,nullptr,OPEN_EXISTING,
    FILE_ATTRIBUTE_NORMAL|FILE_FLAG_RANDOM_ACCESS,nullptr);
  if(h==INVALID_HANDLE_VALUE)return false;
  st.h=h;
  st.pathUtf8=pathUtf8; st.cacheDir=cacheDir;
  LARGE_INTEGER sz;
  st.size=GetFileSizeEx(h,&sz)?(int64_t)sz.QuadPart:0;
  { BY_HANDLE_FILE_INFORMATION fi;
    if(GetFileInformationByHandle(h,&fi)){
      LARGE_INTEGER mt; mt.LowPart=fi.ftLastWriteTime.dwLowDateTime;
      mt.HighPart=(LONG)fi.ftLastWriteTime.dwHighDateTime;
      st.mtime=(int64_t)mt.QuadPart;
    } }
  if(st.size>0){
    st.mapping=CreateFileMappingW(h,nullptr,PAGE_READONLY,0,0,nullptr);
    if(st.mapping){
      void* v=MapViewOfFile(st.mapping,FILE_MAP_READ,0,0,0);
      if(v){st.view=(const uint8_t*)v;st.mmap=true;}
      else{CloseHandle(st.mapping);st.mapping=nullptr;}
    }
  }
  // 4KB = one page: seek refill faults in only what is read
  // (64KB amplified cold open to 211MB/20s, see above). Same
  // size for the file-IO fallback: cold jump-reads amplify
  // there too, and sequential playback throughput is unaffected
  // in practice (OS readahead + cheap small reads).
  // Sequentially warm head+moov before the demuxer jump-reads
  // sample tables (3544 scattered faults = 41s cold, see above).
  prefetchLocalOpen(st);
  if(st.fragNoMfra()){
    loadFragCache(st); // exact duration + seek map when present
    // seekSec is display time (0 at first fragment); tfdt is
    // absolute, so resolve against seekSec+origin or every
    // resume lands one origin early and drifts.
    if(seekSec>0.5&&resolveFragSeek(st,seekSec+(st.firstFragSec>0?st.firstFragSec:0))&&st.spliceOff>0){
      // Splice target fragment is NOT in the prefetched head.
      // Page-touch claimed warm in 2-56ms yet one
      // av_read_frame then blocked 15.8s before the first
      // video packet (2027-01-02 log): touch-one-byte does
      // not prove the demuxer's actual read range is in
      // cache. Instead walk boxes from the target moof and
      // sequentially ReadFile the whole moof+mdat of the
      // target + next two fragments (cap 48MB) into scratch
      // before open -- a real sequential read the OS
      // readahead can run ahead on, covering wherever the
      // mdat actually sits, and splicePreMs reports its true
      // cost in the timing line.
      auto pt0=av_gettime();
      int64_t rangeEnd=st.spliceOff;
      int mdats=0;
      for(int i=0;i<24&&rangeEnd+8<=st.size&&mdats<3;i++){
        int64_t bs=0; char tp[5]; int hl=8;
        if(!readBoxHdr(st,rangeEnd,st.size,bs,tp,hl)||bs<=0)break;
        rangeEnd+=bs;
        if(!strcmp(tp,"mdat"))mdats++;
        if(rangeEnd-st.spliceOff>=48*1024*1024)break;
      }
      int64_t want=std::min<int64_t>(rangeEnd-st.spliceOff,48*1024*1024);
      if(want>0){
        std::vector<uint8_t> scratch(1024*1024);
        LARGE_INTEGER dist; dist.QuadPart=st.spliceOff;
        if(SetFilePointerEx(st.h,dist,nullptr,FILE_BEGIN)){
          int64_t done=0;
          while(done<want&&!localAvioInterrupted(&st)){
            DWORD chunk=(DWORD)std::min<int64_t>((int64_t)scratch.size(),want-done);
            DWORD got=0;
            if(!ReadFile(st.h,scratch.data(),chunk,&got,nullptr)||got==0)break;
            done+=got;
          }
          st.splicePreBytes=done;
          st.prefetchBytes+=done;
        }
        dist.QuadPart=0;
        SetFilePointerEx(st.h,dist,nullptr,FILE_BEGIN);
      }
      st.splicePreMs=(av_gettime()-pt0)/1000;
      st.prefetchMs+=st.splicePreMs;
    }
  }
  const int kAvioBuf=4*1024;
  unsigned char* buf=(unsigned char*)av_malloc(kAvioBuf+64); // +padding libav may over-read
  if(!buf){closeLocalAvio(st);return false;}
  AVIOContext* pb=avio_alloc_context(buf,kAvioBuf,0,&st,localAvioRead,nullptr,localAvioSeek);
  if(!pb){av_free(buf);closeLocalAvio(st);return false;}
  // Fragmented-no-mfra: present non-seekable for the WHOLE
  // playback, not just open + find_stream_info. Restoring
  // seekable after open (the old code) re-armed the scan:
  // when the first video sample lives in a later moof than
  // the audio samples already queued (separate moof per
  // track / audio segment first), mov_read_packet must
  // switch root, and on a seekable input mov_read_default
  // then parses every remaining top-level moof to complete
  // the fragment index before returning that packet --
  // user 2027-01-02 19:29: aPktsBeforeV=188, then one
  // av_read_frame blocked readBlockMs=15072 with
  // avioJumps=2414 across 3.1GB (hot cache the same scan
  // costs 98ms, avioJumps=3150). Local proof (ctypes
  // libavformat, separate_moof audio-first sample, splice
  // onto an audio moof): seekable restored -> 272 reads /
  // 31 jumps to EOF before the first video packet;
  // seekable kept 0 -> 11 reads / 1 jump, first video
  // after the 173 queued audio packets, and 8768 packets
  // to EOF with 1 jump total (fragments parsed lazily,
  // sequentially, like a stream). Seek on this shape is
  // splice-reopen, never avformat_seek_file (silently
  // clamps to fragment 1), and the UI seekable flag comes
  // from isLocal+duration, so nothing needs the flag back.
  // The AVIO seek callback itself still works for sample
  // offsets inside the current fragment; seekable is the
  // demuxer's licence to scan, not our ability to seek.
  pb->seekable=st.fragNoMfra()?0:AVIO_SEEKABLE_NORMAL;
  *outPb=pb; return true;
}
static void ijkPlayerRun(int gen,const std::string& url,double seekSec=0){
  nlog("ijkPlayerRun begin");
  bool isLocal=url.find("://")==std::string::npos||url.rfind("file:",0)==0;
  int maxRetries=isLocal?3:20;
  int retries=0; bool bigProbe=false; bool ended=false;
  bool fatalTimeout=false;
  while(gen==g_gen.load()&&!g_quit.load()&&retries<maxRetries){
    AVFormatContext* ic=avformat_alloc_context();
    if(!ic){Sleep(300);retries++;continue;}
    OpenInterruptCtx ictx; ictx.gen=gen;
    ic->interrupt_callback.callback=[](void*op)->int{
      auto* c=(OpenInterruptCtx*)op;
      if(c->gen!=g_gen.load()||g_quit.load())return 1;
      long long dl=c->deadlineUs.load();
      if(dl>0&&av_gettime()>dl){c->timedOut=true;return 1;}
      return 0;};
    ic->interrupt_callback.opaque=&ictx;
    // Local plain path: memory-mapped custom AVIO (see LocalAvioState).
    // file:// and network keep libav's own protocol. If CreateFile
    // fails, fall back to the file protocol so the real error
    // surfaces through the normal open path.
    LocalAvioState lavio; lavio.ictx=&ictx;
    AVIOContext* lavioPb=nullptr;
    bool isRelayUrl=url.find("127.0.0.1")!=std::string::npos&&url.find("/ts/")!=std::string::npos;
    std::string cacheDir;
    {std::lock_guard<std::mutex>lk(g_curMtx); cacheDir=g_cacheDir;}
    if(isLocal&&url.find("://")==std::string::npos&&openLocalAvio(url,lavio,&lavioPb,seekSec,cacheDir)){
      ic->pb=lavioPb;
      ic->flags|=AVFMT_FLAG_CUSTOM_IO;
    }
    auto closeIc=[&]{
      if(ic)avformat_close_input(&ic);
      if(lavioPb)avio_context_free(&lavioPb);
      closeLocalAvio(lavio);
    };
    AVDictionary* opt=nullptr;
    // Browser-shaped request: the TS source throttled a plain Lavf
    // UA to 26-52KB/s while browsers pull 250KB/s+. Fast switch
    // (log 19:42-19:44): open_input alone took 0.74-1.79s per TS
    // channel waiting to fill the 512K probe at source speed, and a
    // slow channel timed out (-138) twice (~8s) reopening an empty
    // relay. 256K/0.3s still spans ~1s of TS (audio PES every
    // ~0.33s, so audio is usually found); relay URLs get a 5s
    // rw_timeout so a slow first byte waits once instead of retry
    // churn. CI b026052: shifted-epoch TS audio codecpar stayed
    // incomplete (0 channels, no start_time) inside 256K/0.3s and
    // reopening with identical probe parameters deterministically
    // failed again, ending audio=0. Escalate probe on retry: first
    // attempt stays fast, a no-audio reopen probes 1M/1s.
    // Only OUR relay URL (127.0.0.1/.../ts/<token>.ts) is known
    // MPEG-TS. Everything else -- local files of any extension or
    // none, direct network streams -- is probed by libav from
    // content, so misnamed/extension-less media still plays and a
    // ".ts" substring in a path/query cannot force the wrong
    // demuxer (all-formats support, 2026-12-30).
    bool isRelay=isRelayUrl;
    if(isLocal){
      // Local file: direct libav open, no relay, no proxy, no
      // reconnect churn. Probe audit (2026-12-30 cold-open):
      // probesize 1MB bounds format probing to the file head,
      // analyzeduration 1s bounds find_stream_info to ~1s of
      // stream -- open never scans the whole file; the moov/
      // track tables are the only tail reads. bigProbe (5MB/5s)
      // escalates once only if stream info came back incomplete.
      // bytesRead in the open logs proves the actual volume.
      // seekCount=3223 on the user's 2h mp4 is normal mov
      // behavior (per-track sample tables jump-read), not probe
      // churn: the 1MB head probe is sequential. The fix for
      // the amplification is the 4KB AVIO buffer, not fewer
      // seeks.
      av_dict_set(&opt,"analyzeduration",bigProbe?"5000000":"1000000",0);
      av_dict_set(&opt,"probesize",bigProbe?"5242880":"1048576",0);
      // Chapters are not used by the UI; parsing them can add
      // extra index jump-reads on cold open. Duration/seek are
      // unaffected (track tables, not chapter table).
      av_dict_set(&opt,"ignore_chapters","1",0);
      // Fragmented MP4 with mfra index: use_mfra_for=pts stops
      // libav scanning every moof at open (user file B: 3724
      // seeks, openMs=24670 cold). Duration then reads as the
      // first fragment only; lavio.fragDurSec (tfra) overrides
      // it at seekinfo. No mfra -> option unset, scan remains.
      if(lavio.fragmented&&lavio.hasMfra)
        av_dict_set(&opt,"use_mfra_for","pts",0);
    }else{
      av_dict_set(&opt,"reconnect","1",0);
      av_dict_set(&opt,"reconnect_delay_max","2",0);
      av_dict_set(&opt,"rw_timeout",isRelay?"5000000":"8000000",0);
      av_dict_set(&opt,"analyzeduration",bigProbe?"1000000":"300000",0);
      av_dict_set(&opt,"probesize",bigProbe?"1048576":"262144",0);
      av_dict_set(&opt,"buffer_size","1048576",0);
      av_dict_set(&opt,"http_persistent","1",0);
      av_dict_set(&opt,"multiple_requests","1",0);
      av_dict_set(&opt,"user_agent","Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",0);
      { std::string origin=url; auto pp=origin.find("://");
        auto ps=pp==std::string::npos?std::string::npos:origin.find('/',pp+3);
        if(ps!=std::string::npos)origin=origin.substr(0,ps)+"/";
        std::string hdr="Referer: "+origin+"\r\nAccept: */*\r\nIcy-MetaData: 0\r\n";
        av_dict_set(&opt,"headers",hdr.c_str(),0); }
      // Direct network video follows the Windows system proxy
      // (controller resolves it; relay traffic uses Electron net
      // with session mode=system). Local files never proxy.
      if(!isRelay){ std::string px;{std::lock_guard<std::mutex>lk(g_proxyMtx);px=g_proxyUrl;}
        if(!px.empty())av_dict_set(&opt,"http_proxy",px.c_str(),0); }
    }
    av_dict_set(&opt,"fflags","+nobuffer+genpts+discardcorrupt",0);
    // Segment log: extension + byte length survive even for long
    // CJK filenames (the controller log truncates the middle).
    // Path arrives as full UTF-8 (napi_get_value_string_utf8) and
    // libav's file protocol converts UTF-8 -> wide on Windows, so
    // long Chinese/Japanese names are not mangled or truncated
    // here; logging ext/bytes lets the next user log prove it.
    { std::string ext="none"; auto slash=url.find_last_of("/\\");
      auto dot=url.find_last_of('.');
      if(dot!=std::string::npos&&(slash==std::string::npos||dot>slash)&&url.size()-dot<=10)
        ext=url.substr(dot+1);
      for(char&ch:ext)if(!isalnum((unsigned char)ch)&&ch!='+'&&ch!='-')ch='_';
      char b[768];snprintf(b,sizeof b,"step open ext=%s pathBytes=%zu local=%d relay=%d attempt=%d avio=%s moovOff=%lld moovSize=%lld prefetchMs=%lld prefetchBytes=%lld frag=%d mfra=%d mfraOff=%lld mfraSize=%lld fragDur=%.3f fragExact=%d spliceOff=%lld spliceBase=%.3f boxes=%s",
        ext.c_str(),url.size(),isLocal?1:0,isRelay?1:0,retries,lavioPb?(lavio.mmap?"mmap":"file"):"default",
        (long long)lavio.moovOff,(long long)lavio.moovSize,
        (long long)lavio.prefetchMs,(long long)lavio.prefetchBytes,
        lavio.fragmented?1:0,lavio.hasMfra?1:0,
        (long long)lavio.mfraOff,(long long)lavio.mfraSize,lavio.fragDurSec,
        lavio.fragDurExact?1:0,(long long)lavio.spliceOff,lavio.spliceBaseSec,
        lavio.boxList.empty()?"-":lavio.boxList.c_str());out(b); }
    auto openT0=av_gettime();
    // Open+find deadline is ONLY an anti-wedge guard now: local
    // and relay 60s, direct network 15s (rw_timeout already
    // bounds individual reads there). A slow-but-successful open
    // must play, not error: user log 2026-12-30 13:50, mmap
    // open succeeded at 20.0s and the old 20s hard deadline
    // turned it into error-final with no picture at all --
    // worse than waiting. Past the 20s soft mark we log a warn
    // and continue. Controller watchdog (65s) is the second
    // line if IO blocks where the callback cannot run.
    long long openBudgetUs=(isLocal||isRelay?60:15)*1000000LL;
    long long softBudgetUs=20*1000000LL;
    ictx.deadlineUs=openT0+openBudgetUs;
    // Relay stream is always MPEG-TS (HLS relay concatenates TS
    // segments): naming the demuxer skips format probing entirely.
    // Direct/local sources pass nullptr and probe by content.
    const AVInputFormat* fmt=isRelay?av_find_input_format("mpegts"):nullptr;
    int openErr=avformat_open_input(&ic,url.c_str(),fmt,&opt);
    av_dict_free(&opt);
    {char b[512];snprintf(b,sizeof b,"step open_input done openMs=%lld err=%d timeout=%d avio=%s bytesRead=%lld seekCount=%lld fileSize=%lld realSeek=%lld querySeek=%lld moovOff=%lld moovSize=%lld prefetchMs=%lld prefetchBytes=%lld jumpPrefetchBytes=%lld fmt=%s frag=%d mfra=%d fragDur=%.3f",
      (long long)((av_gettime()-openT0)/1000),openErr,ictx.timedOut.load()?1:0,
      lavioPb?(lavio.mmap?"mmap":"file"):"default",
      (long long)lavio.bytesRead,lavio.seekCount,(long long)lavio.size,
      lavio.realSeekCount,lavio.querySeekCount,
      (long long)lavio.moovOff,(long long)lavio.moovSize,
      (long long)lavio.prefetchMs,(long long)lavio.prefetchBytes,
      (long long)lavio.jumpPrefetchBytes,
      (openErr>=0&&ic->iformat&&ic->iformat->name)?ic->iformat->name:"-",
      lavio.fragmented?1:0,lavio.hasMfra?1:0,lavio.fragDurSec);out(b);}
    if(openErr>=0&&av_gettime()-openT0>softBudgetUs){
      // Slow open that SUCCEEDED: warn and play. Rejecting it
      // (old hard deadline) left the user with no picture after
      // a 20s wait (2026-12-30 13:50). Give find_stream_info
      // its own anti-wedge window so a 59s open does not get
      // interrupted 1s into probing.
      char b[256];snprintf(b,sizeof b,"warn open slow %lldms past soft budget, continuing (bytesRead=%lld seekCount=%lld)",
        (long long)((av_gettime()-openT0)/1000),(long long)lavio.bytesRead,lavio.seekCount);out(b);
      ictx.timedOut=false; ictx.deadlineUs=av_gettime()+openBudgetUs; }
    if(openErr<0){char eb[128];av_strerror(openErr,eb,sizeof eb);
      if(ictx.timedOut.load()&&gen==g_gen.load()&&!g_quit.load()){
        // Timeout (60s anti-wedge) is fatal, not retryable:
        // retrying would triple the wait before any error.
        char b[256];snprintf(b,sizeof b,"error open timeout after %lldms (%d %s)",
          (long long)((av_gettime()-openT0)/1000),openErr,eb);out(b);
        fatalTimeout=true; closeIc(); break; }
      char b[256];snprintf(b,sizeof b,"error open failed (%d %s), retry",openErr,eb);out(b);
      closeIc(); Sleep(100);retries++;continue;}
    int vi=av_find_best_stream(ic,AVMEDIA_TYPE_VIDEO,-1,-1,nullptr,0);
    int ai=av_find_best_stream(ic,AVMEDIA_TYPE_AUDIO,-1,vi,nullptr,0);
    // Skip find_stream_info ONLY for live paths (relay / non-seekable
    // network) when open already yielded complete codecpar +
    // per-stream start_time (the common live TS case): it re-reads
    // up to analyzeduration of stream before threads start (log:
    // find->threads 0.23-1.89s). Local files and file-like VOD must
    // probe -- see needInfo below (duration/seekable depend on it).
    auto streamReady=[&](int idx,bool video)->bool{
      if(idx<0||!ic->streams[idx]->codecpar)return false;
      auto*cp=ic->streams[idx]->codecpar;
      if(cp->codec_id==AV_CODEC_ID_NONE)return false;
      // Fragmented-no-mfra: empty_moov may leave start_time
      // unset; first fragment tfdt is our timeline origin.
      if(ic->streams[idx]->start_time==AV_NOPTS_VALUE&&
         !(lavio.fragNoMfra()&&lavio.firstFragSec>=0))return false;
      return video?(cp->width>0&&cp->height>0)
                  :(cp->sample_rate>0&&cp->ch_layout.nb_channels>0);};
    // Header duration without probing: ic->duration is only filled
    // by estimate_timings inside avformat_find_stream_info (or by a
    // few demuxers from container metadata); per-stream duration
    // comes from the track table (mp4/mkv/avi). CI 2026-12-30:
    // skipping find_stream_info for a local mp4 left duration=-1,
    // seekable=0 -- progress bar/seek/resume all dead.
    auto headerDurSec=[&]()->double{
      if(ic->duration>0)return ic->duration/(double)AV_TIME_BASE;
      double best=-1; int idxs[2]={vi,ai};
      for(int k=0;k<2;k++){int idx=idxs[k];
        if(idx>=0&&ic->streams[idx]->duration>0){
          double d=ic->streams[idx]->duration*av_q2d(ic->streams[idx]->time_base);
          if(d>best)best=d;}}
      return best;};
    bool streamsOk=streamReady(vi,true)&&ai>=0&&streamReady(ai,false);
    // ijkplayer/ffplay always find_stream_info before prepare.
    // Local files: always (probe caps 1MB/1s on local disk are
    // fast; duration/seekable estimation needs it -- ts/ogg/mp3
    // duration only exists after estimate_timings). Direct network
    // file-like VOD (seekable IO = HTTP Range): probe when the
    // header carries no duration. Relay live/HLS and non-seekable
    // live keep the skip: no start-latency regression there, the
    // controller owns relay seek/duration.
    bool fileLikeVod=!isRelay&&ic->pb&&ic->pb->seekable;
    // 极速 (2027-01-01 user: 打开还是很慢, openMs=0 but first
    // frame 2-7s): find_stream_info re-reads up to
    // analyzeduration of stream before any thread starts. When
    // the header already carries complete codecpar+extradata
    // and a duration (track table, or our frag estimate for
    // fragmented-no-mfra whose duration/seek are ours anyway),
    // probing buys nothing and delays first frame -- skip it.
    // The 2026-12-30 regression (duration=-1/seekable=0) came
    // from skipping WITHOUT a header duration; headerOk keeps
    // that gate: ts/ogg/mp3 and incomplete headers still probe.
    auto extraOk=[&](int idx)->bool{
      return idx<0||(ic->streams[idx]->codecpar&&
                     ic->streams[idx]->codecpar->extradata_size>0);};
    bool headerOk=streamsOk&&extraOk(vi)&&extraOk(ai)&&
      (headerDurSec()>0||(lavio.fragNoMfra()&&lavio.fragDurSec>0));
    bool needInfo=!streamsOk||!extraOk(vi)||!extraOk(ai)||
      (isLocal&&!headerOk)||(fileLikeVod&&headerDurSec()<=0&&!headerOk);
    bool didFindInfo=false; long long findMs=-1;
    if(!needInfo){
      char b[160];snprintf(b,sizeof b,"step find_stream_info skipped openMs=%lld headerDur=%.3f",
        (long long)((av_gettime()-openT0)/1000),headerDurSec());out(b);
    }else{
      out("step find_stream_info"); didFindInfo=true;
      auto findT0=av_gettime();
      int findErr=avformat_find_stream_info(ic,nullptr);
      findMs=(av_gettime()-findT0)/1000;
      {char b[256];snprintf(b,sizeof b,"step find_stream_info done findMs=%lld err=%d timeout=%d avio=%s bytesRead=%lld seekCount=%lld",
        (long long)((av_gettime()-findT0)/1000),findErr,ictx.timedOut.load()?1:0,
        lavioPb?(lavio.mmap?"mmap":"file"):"default",
        (long long)lavio.bytesRead,lavio.seekCount);out(b);}
      if(findErr>=0&&av_gettime()-openT0>softBudgetUs){
        // Same rule as open_input: slow success plays, warn only.
        char b[256];snprintf(b,sizeof b,"warn find_stream_info slow, total open %lldms past soft budget, continuing (bytesRead=%lld seekCount=%lld)",
          (long long)((av_gettime()-openT0)/1000),(long long)lavio.bytesRead,lavio.seekCount);out(b); }
      if(findErr<0){
        bool to=ictx.timedOut.load();
        closeIc();
        if(to&&gen==g_gen.load()&&!g_quit.load()){fatalTimeout=true;break;}
        Sleep(100);retries++;continue;}
      vi=av_find_best_stream(ic,AVMEDIA_TYPE_VIDEO,-1,-1,nullptr,0);
      ai=av_find_best_stream(ic,AVMEDIA_TYPE_AUDIO,-1,vi,nullptr,0);
    }
    // Stream info is in: the open deadline must never interrupt
    // normal playback reads (demux loop uses the same ic).
    ictx.deadlineUs=0;
    if(lavioPb&&lavio.fragNoMfra()){
      // Open+probe done without the moof scan. Do NOT restore
      // lavioPb->seekable here: on a seekable input the first
      // root switch inside av_read_frame scans every remaining
      // moof to complete the fragment index (user 2027-01-02
      // 19:29 readBlockMs=15072, avioJumps=2414; local proof
      // in openLocalAvio). Non-seekable presentation for the
      // whole playback keeps fragment parsing lazy and
      // sequential; seek is splice-reopen. Build our own
      // fragment index in the background for exact
      // duration/seeks instead.
      startFragIndexer(lavio);
    }
    if(vi<0&&ai<0){closeIc();out("error no audio/video stream");Sleep(300);retries++;continue;}
    // No audio after a real find_stream_info = genuinely silent
    // file (accept); only escalate probe when info was skipped.
    if(vi>=0&&ai<0&&!didFindInfo&&!bigProbe){closeIc();out("error no audio stream in probe, reopen bigProbe");bigProbe=true;Sleep(100);retries++;continue;}
    if(vi>=0&&(ic->streams[vi]->disposition&AV_DISPOSITION_ATTACHED_PIC)){
      out("attached cover picture ignored, audio-only"); vi=-1; }
    if(vi<0)out("audio-only source (no video stream)");
    bigProbe=false; // next reconnect starts fast again
    AVCodecContext* vc=nullptr; bool hw=false;
    if(vi>=0){
    vc=avcodec_alloc_context3(nullptr);
    if(!vc||!ic->streams[vi]->codecpar||avcodec_parameters_to_context(vc,ic->streams[vi]->codecpar)<0){
      out("error video codec ctx"); if(vc)avcodec_free_context(&vc);
      closeIc();Sleep(300);retries++;continue;}
    vc->thread_count=1; vc->skip_loop_filter=AVDISCARD_ALL;
    // Device is prewarmed at init (jsInit background thread):
    // first-load codec segment was ~600ms in the 2027-01-02
    // user log (codecs=2006, open_input done at 416ms of it),
    // most of it first-time D3D11VA device creation on the
    // click path. ensureHwDevice is a no-op once warm.
    AVBufferRef* hwdev=ensureHwDevice();
    if(hwdev){ vc->hw_device_ctx=av_buffer_ref(hwdev); vc->get_format=getFmt; hw=true; }
    const AVCodec* vcodec=avcodec_find_decoder(vc->codec_id);
    if(!vcodec){out("error no video decoder");avcodec_free_context(&vc);closeIc();Sleep(300);retries++;continue;}
    if(avcodec_open2(vc,vcodec,nullptr)<0){ // retry software
      avcodec_free_context(&vc); vc=avcodec_alloc_context3(nullptr);
      if(vc){avcodec_parameters_to_context(vc,ic->streams[vi]->codecpar); vc->thread_count=4;}
      hw=false;
      if(!vc||avcodec_open2(vc,vcodec,nullptr)<0){
        if(vc)avcodec_free_context(&vc); closeIc();Sleep(300);retries++;continue;} }
    } // vi>=0
    AVCodecContext* ac=nullptr;
    if(ai>=0){ac=avcodec_alloc_context3(nullptr);
      if(!ac||!ic->streams[ai]->codecpar||avcodec_parameters_to_context(ac,ic->streams[ai]->codecpar)<0){
        if(ac)avcodec_free_context(&ac); ac=nullptr; ai=-1;}
      else{const AVCodec* acodec=avcodec_find_decoder(ac->codec_id);
        if(!acodec||avcodec_open2(ac,acodec,nullptr)<0){avcodec_free_context(&ac);ac=nullptr;ai=-1;}}}
    // Common timeline bases: per-stream start_time (see header).
    int64_t startTb[2]={0,0}; double startOffset=0;
    if(vi>=0&&ic->streams[vi]->start_time!=AV_NOPTS_VALUE)startTb[0]=ic->streams[vi]->start_time;
    if(ai>=0&&ic->streams[ai]->start_time!=AV_NOPTS_VALUE)startTb[1]=ic->streams[ai]->start_time;
    // Fragmented-no-mfra packet pts are absolute tfdt times on
    // both the plain and splice presentations, so the timeline
    // origin is the first fragment tfdt (firstPts=1.067 in user
    // logs) -- always, whether find_stream_info ran or was
    // skipped for 极速 and whether this open is a splice seek.
    // CI 53135249087: probe skipped left start_time unset, the
    // origin was synthesized from firstFragSec, then the old
    // splice adjustment subtracted spliceBaseSec on top, so
    // seek(57) displayed pos=114.5 (double-counted base).
    // One origin, no splice adjustment: pos = absPts - origin.
    if(lavio.fragNoMfra()&&lavio.firstFragSec>=0){
      if(vi>=0)startTb[0]=llround(lavio.firstFragSec/av_q2d(ic->streams[vi]->time_base));
      if(ai>=0)startTb[1]=llround(lavio.firstFragSec/av_q2d(ic->streams[ai]->time_base));
    }else if(lavio.spliceOff>0&&lavio.spliceBaseSec>=0){
      // No known origin (tfdt parse failed): stream start_time
      // is the target fragment's absolute tfdt; rebasing by it
      // would display the seek point as 0, so rebase only down
      // to spliceBaseSec and keep absolute position.
      if(vi>=0)startTb[0]-=llround(lavio.spliceBaseSec/av_q2d(ic->streams[vi]->time_base));
      if(ai>=0)startTb[1]-=llround(lavio.spliceBaseSec/av_q2d(ic->streams[ai]->time_base));
    }
    if(ai>=0&&vi>=0){
      double vs=startTb[0]*av_q2d(ic->streams[vi]->time_base);
      double as=startTb[1]*av_q2d(ic->streams[ai]->time_base);
      startOffset=as-vs;
      char b[160];snprintf(b,sizeof b,"ijkplayer extractor start_time vStart=%.3f aStart=%.3f offset=%.3f",vs,as,startOffset);out(b);
    }
    out("ijkplayer framedrop=5 packet-buffering=0 infbuf=1 start-on-prepared mediacodec=d3d11va state=BUFFERING");
    SampleQueue vq,aq; vq.maxQ=(g_profile.load()&2)?1200:700; aq.maxQ=(g_profile.load()&2)?2400:1400;
    RendererFrameQueue pictq; MediaClock audclk;
    std::atomic<bool> started{false}, gateOpen{false}, perfStop{false};
    // Click->first-frame timing breakdown (2027-01-01 极速):
    // every segment from loadT0, logged once at started so one
    // user log names the biggest head instead of guessing.
    auto msSinceLoad=[&]()->long long{
      long long t0=g_loadT0.load();
      return t0?(av_gettime()-t0)/1000:-1; };
    std::atomic<long long> tFirstVPkt{-1},tFirstAPkt{-1},tFirstVFrame{-1},
      tFirstRenderTry{-1},renderFailsBeforeStarted{0},aPktsBeforeV{0},
      aGateMs{0},readBlockMs{0},aDropBeforeV{0};
    long long codecMs=msSinceLoad();
    std::atomic<long long> frames{0},drops{0},readBytes{0};
    std::atomic<long long> vDecMs{0},vDecN{0},aDecMs{0},aDecN{0},rDiffMs{0},rDiffN{0};
    std::atomic<double> lastRenderPts{-1}, corrTotal{0};
    AudioSink& was=g_wasObj; bool haveAudio=false;
    if(ac){ std::lock_guard<std::mutex>lk(g_wasMtx); if(!was.ok)was.init(); haveAudio=was.ok; }
    if(haveAudio){std::lock_guard<std::mutex>lk(g_wasMtx); was.reset();}
    codecMs=msSinceLoad();
    {char b[96];snprintf(b,sizeof b,"step codecs open openMs=%lld",(long long)((av_gettime()-openT0)/1000));out(b);}
    // Seekability: finite duration + seekable IO (file / HTTP Range)
    // or HLS demuxer (DVR window). Pure live TS/HLS via the relay has
    // no duration and non-seekable IO -> seekable=0, UI disables the
    // bar instead of pretending. Relay HLS/TS-file seek is handled
    // by the controller restarting the relay at an offset.
    double durSec=ic->duration>0?ic->duration/(double)AV_TIME_BASE:-1;
    // Fallback: track-table stream duration (mp4/mkv/avi) when the
    // container duration was not estimated. Stream duration is a
    // length in stream time_base; position is rebased to
    // start_time, so do not add the start offset here.
    double streamDur=-1;
    {int idxs[2]={vi,ai};
     for(int k=0;k<2;k++){int idx=idxs[k];
       if(idx>=0&&ic->streams[idx]->duration>0){
         double d=ic->streams[idx]->duration*av_q2d(ic->streams[idx]->time_base);
         if(d>streamDur)streamDur=d;}}}
    if(durSec<=0)durSec=streamDur;
    // Fragmented + mfra: libav duration is the first fragment
    // only (~1s on a 2h file); tfra-derived fragDurSec is the
    // real length. Only override when clearly larger so a
    // bogus tfra parse cannot shrink a correct duration.
    if(lavio.fragDurSec>0&&(durSec<=0||lavio.fragDurSec>durSec*1.5))
      durSec=lavio.fragDurSec;
    // Fragmented-no-mfra: libav duration is the first fragment
    // (or a virtual-size estimate when spliced); ours is the
    // mvhd/head-bitrate estimate, exact once indexed/cached.
    if(lavio.fragNoMfra()&&lavio.fragDurSec>0)
      durSec=lavio.fragDurSec;
    bool isHls=ic->iformat&&ic->iformat->name&&strstr(ic->iformat->name,"hls");
    int seekable=(durSec>0&&(isLocal||(ic->pb&&ic->pb->seekable)||isHls))?1:0;
    g_durSec=durSec; g_seekable=seekable; g_posSec=seekSec>0?seekSec:0;
    {char b[384];snprintf(b,sizeof b,"seekinfo seekable=%d duration=%.3f findInfo=%d streamDur=%.3f local=%d fmt=%s frag=%d mfra=%d fragDur=%.3f fragExact=%d spliceBase=%.3f v=%s %dx%d nbFrames=%lld a=%s sr=%d ch=%d",
      seekable,durSec,didFindInfo?1:0,streamDur,isLocal?1:0,
      (ic->iformat&&ic->iformat->name)?ic->iformat->name:"-",
      lavio.fragmented?1:0,lavio.hasMfra?1:0,lavio.fragDurSec,
      lavio.fragDurExact?1:0,lavio.spliceBaseSec,
      vi>=0?avcodec_get_name(ic->streams[vi]->codecpar->codec_id):"-",
      vi>=0?ic->streams[vi]->codecpar->width:0,
      vi>=0?ic->streams[vi]->codecpar->height:0,
      vi>=0?(long long)ic->streams[vi]->nb_frames:0LL,
      ai>=0?avcodec_get_name(ic->streams[ai]->codecpar->codec_id):"-",
      ai>=0?ic->streams[ai]->codecpar->sample_rate:0,
      ai>=0?ic->streams[ai]->codecpar->ch_layout.nb_channels:0);out(b);}
    if(seekSec>0.5){
      if(lavio.spliceOff>0){
        char b[160];snprintf(b,sizeof b,"seek target=%.3f splice base=%.3f moofOff=%lld",
          seekSec,lavio.spliceBaseSec,(long long)lavio.spliceOff);out(b);
        g_posSec=lavio.spliceBaseSec-(lavio.firstFragSec>0?lavio.firstFragSec:0);
      }else if(lavio.fragNoMfra()){
        // Splice resolve failed: avformat_seek_file would
        // silently clamp to fragment 1. Play from start and
        // say so in the log instead of pretending.
        char b[160];snprintf(b,sizeof b,"seek target=%.3f splice resolve failed, from start",seekSec);out(b);
        g_posSec=0;
      }else if(seekable){
        int64_t ts=llround(seekSec*AV_TIME_BASE)+(ic->start_time!=AV_NOPTS_VALUE?ic->start_time:0);
        int sr=avformat_seek_file(ic,-1,INT64_MIN,ts,INT64_MAX,0);
        if(sr<0){int si2=vi>=0?vi:ai; if(si2>=0)sr=av_seek_frame(ic,si2,llround(seekSec/av_q2d(ic->streams[si2]->time_base))+startTb[vi>=0?0:1],AVSEEK_FLAG_BACKWARD);}
        char b[128];snprintf(b,sizeof b,"seek target=%.3f result=%d",seekSec,sr);out(b);
        if(sr<0)g_posSec=0;
      }else{
        char b[128];snprintf(b,sizeof b,"seek target=%.3f unsupported (not seekable)",seekSec);out(b);
        g_posSec=0;
      }
      seekSec=0; // reconnects resume at live edge, not the seek point
    }

    std::thread vth([&]{ SetThreadPriority(GetCurrentThread(),THREAD_PRIORITY_NORMAL);
      AVFrame* fr=av_frame_alloc();
      auto pushVideo=[&](AVFrame* f)->bool{
        double pts=f->best_effort_timestamp==AV_NOPTS_VALUE?-1
          :f->best_effort_timestamp*av_q2d(ic->streams[vi]->time_base);
        double dur=f->duration>0?f->duration*av_q2d(ic->streams[vi]->time_base):0.033;
        if(tFirstVFrame.load()<0)tFirstVFrame=msSinceLoad();
        AVFrame* c=av_frame_clone(f);
        if(!c||!pictq.push(c,pts,dur,gen)){if(c)av_frame_free(&c);return false;}
        return true; };
      while(gen==g_gen.load()&&!g_quit.load()){
        while(g_paused.load()&&gen==g_gen.load()&&!g_quit.load())Sleep(20);
        AVPacket* p=vq.pop(); if(!p){if(vq.eof.load())break;continue;}
        auto dt0=av_gettime();
        int sendErr=avcodec_send_packet(vc,p);
        if(sendErr==AVERROR(EAGAIN)){
          while(avcodec_receive_frame(vc,fr)==0){pushVideo(fr);av_frame_unref(fr);}
          sendErr=avcodec_send_packet(vc,p); }
        av_packet_free(&p); if(sendErr<0)continue;
        while(avcodec_receive_frame(vc,fr)==0){
          bool ok=pushVideo(fr); av_frame_unref(fr); if(!ok)break; }
        vDecMs+=(av_gettime()-dt0)/1000; vDecN++;
      }
      pictq.setEof(); av_frame_free(&fr);
    });

    // Render thread: pace frames to the audio master clock.
    std::thread rth([&]{ SetThreadPriority(GetCurrentThread(),THREAD_PRIORITY_HIGHEST);
      timeBeginPeriod(1); g_renderActive=true;
      // Park while paused and ack the pause epoch so jsPause only
      // returns once no further frame can present. Used at loop
      // top, inside the pacing wait (a popped frame must not
      // present via the stalled-clock break while paused) and
      // right before renderFrame.
      auto parkIfPaused=[&]{
        while(g_paused.load()&&gen==g_gen.load()&&!g_quit.load()){
          g_renderPauseAck=g_pauseEpoch.load(); Sleep(10); } };
      double gateStart=av_gettime()/1e6; bool gated=false;
      while(gen==g_gen.load()&&!g_quit.load()){
        parkIfPaused();
        if(gen!=g_gen.load()||g_quit.load())break;
        RendererFrameQueue::Item it; if(!pictq.pop(it)){if(pictq.eof.load()&&pictq.size()==0)break;continue;}
        double pts=it.pts, dur=it.dur>0?it.dur:0.033;
        // Drop late frames before sleeping: dropping after a pacing
        // sleep caps catch-up below audio rate and diff worsens.
        if(gated&&started.load()&&haveAudio&&pts>=0){
          double diff0=pts-audclk.get();
          if(!isnan(diff0)&&diff0<-0.15&&pictq.size()>0){
            drops++; av_frame_free(&it.fr); continue; } }
        if(gated&&haveAudio&&pts>=0){
          // Hold poster until the audio clock starts (audio is held
          // at the prebuffer gate), then wait the full diff while
          // the clock advances; break out only on a stalled clock.
          double waitStart=av_gettime()/1e6, lastClk=audclk.get(), lastAdv=waitStart;
          while(gen==g_gen.load()&&!g_quit.load()){
            if(g_paused.load()){ parkIfPaused();
              // Resume: restart the stall timers, the clock was
              // frozen during the pause, not stalled.
              waitStart=av_gettime()/1e6; lastClk=audclk.get(); lastAdv=waitStart;
              if(gen!=g_gen.load()||g_quit.load())break; continue; }
            double clk=audclk.get(), now=av_gettime()/1e6;
            if(isnan(clk)){ if(now-waitStart>5.0)break; Sleep(5); continue; }
            double diff=pts-clk;
            if(diff<=0.002)break;
            if(clk>lastClk+0.001){lastClk=clk;lastAdv=now;}
            if(now-lastAdv>0.5||now-waitStart>1.5)break;
            Sleep((DWORD)std::max(1.0,std::min((diff-0.002)*1000.0,10.0)));
          }
        } else if(gated&&!haveAudio){
          Sleep((DWORD)std::max(1.0,dur*1000.0/std::max(0.25,g_speed.load())));
        }
        double diff=haveAudio&&pts>=0?pts-audclk.get():NAN;
        if(started.load()&&!isnan(diff)&&diff<-0.15&&pictq.size()>0){
          drops++; av_frame_free(&it.fr); continue; }
        // Final gate: a pause that landed during pacing/no-audio
        // sleep holds this frame instead of presenting it.
        parkIfPaused();
        if(gen!=g_gen.load()||g_quit.load()){ av_frame_free(&it.fr); break; }
        diff=haveAudio&&pts>=0?pts-audclk.get():NAN;
        if(tFirstRenderTry.load()<0)tFirstRenderTry=msSinceLoad();
        bool renderOk=renderFrame(it.fr,false); // Present(0): DWM composites flip swapchain; vsync-blocking Present jittered 50fps m3u8 (log fps 7-24)
        if(!renderOk&&!started.load())renderFailsBeforeStarted++;
        if(renderOk){
          frames++; lastRenderPts=pts;
          if(gated&&!isnan(diff)){rDiffMs+=(long long)(diff*1000);rDiffN++;}
          if(!started.exchange(true)&&gen==g_gen.load()&&!g_quit.load()){
            g_firstFrameAtUs=av_gettime(); g_firstFrameGen=gen;
            char b[160];snprintf(b,sizeof b,"started %dx%d hwdec=%s audio=%d firstFrameMs=%lld",
              it.fr->width,it.fr->height,hw?"d3d11va":"software",ac?1:0,
              g_loadT0.load()?(long long)((av_gettime()-g_loadT0.load())/1000):-1LL);out(b);
            char tb[640];snprintf(tb,sizeof tb,
              "step timing stopOld=%lld prefetch=%lld prefetchBytes=%lld splicePreBytes=%lld splicePreMs=%lld openStartAt=%lld find=%lld codecs=%lld firstVPkt=%lld firstAPkt=%lld aPktsBeforeV=%lld aGateMs=%lld readBlockMs=%lld aDropBeforeV=%lld avioReads=%lld avioKB=%lld avioJumps=%lld avioMaxMs=%lld avioMaxOff=%lld avioRangeMB=%lld firstVFrame=%lld firstRenderTry=%lld renderFails=%lld total=%lld",
              g_stopOldMs.load(),(long long)lavio.prefetchMs,
              (long long)lavio.prefetchBytes,
              (long long)lavio.splicePreBytes,(long long)lavio.splicePreMs,
              (long long)((openT0-(g_loadT0.load()?g_loadT0.load():openT0))/1000),
              findMs,codecMs,tFirstVPkt.load(),tFirstAPkt.load(),
              aPktsBeforeV.load(),aGateMs.load(),readBlockMs.load(),aDropBeforeV.load(),
              (long long)lavio.avioReads,(long long)(lavio.avioBytes/1024),
              (long long)lavio.avioJumpReads,(long long)lavio.avioMaxReadMs,
              (long long)lavio.avioMaxReadOff,
              (long long)((lavio.avioMaxOff>lavio.avioMinOff&&lavio.avioMinOff>=0)
                ?(lavio.avioMaxOff-lavio.avioMinOff)/(1024*1024):0),
              tFirstVFrame.load(),tFirstRenderTry.load(),
              renderFailsBeforeStarted.load(),msSinceLoad());out(tb);}
          if(!gated){ gated=true;
            // Prebuffer gate: poster shown, audio held until ~1s is
            // queued (cap 0.6s) so playback does not starve at once.
            {int pf=g_profile.load(); size_t gv=(pf&2)?48:12, ga=(pf&2)?180:45;
             double cap=(pf&2)?0.8:0.3; // ijkplayer start-on-prepared: short gate, deep stock behind it
             while(gen==g_gen.load()&&!g_quit.load()&&vq.size()<gv&&aq.size()<ga
                  &&av_gettime()/1e6-gateStart<cap)Sleep(10);}
            gateOpen=true; placeWindow();
            char b[128];snprintf(b,sizeof b,"ijkplayer prebuffer gate vq=%zu aq=%zu waitMs=%d vis=%d",
              vq.size(),aq.size(),(int)((av_gettime()/1e6-gateStart)*1000),
              (g_hwnd&&IsWindowVisible(g_hwnd))?1:0);out(b); }
        }
        av_frame_free(&it.fr);
      }
      g_renderActive=false;
    });

    std::thread ath([&]{ SetThreadPriority(GetCurrentThread(),THREAD_PRIORITY_HIGHEST);
      CoInitializeEx(nullptr,COINIT_MULTITHREADED);
      if(!ac){CoUninitialize();return;}
      g_audioActive=true;
      AVFrame* fr=av_frame_alloc(); SwrContext* swr=nullptr; bool wroteAudio=false; double curSpeed=0;
      AudioGate audioGate; // total gate cap across packets, see wait below
      bool devicePaused=false;
      // Park while paused: stop the device (queued samples kept,
      // sound stops now), ack the pause epoch, resume on unpark.
      // If the run ends while parked, stopPlayer silence()/reset()
      // owns the device state for the next load.
      auto parkAudioIfPaused=[&]{
        while(g_paused.load()&&gen==g_gen.load()&&!g_quit.load()){
          if(!devicePaused){ was.setPaused(true); devicePaused=true; }
          g_audioPauseAck=g_pauseEpoch.load(); Sleep(10); }
        if(devicePaused&&gen==g_gen.load()&&!g_quit.load()){
          was.setPaused(false); devicePaused=false; } };
      while(gen==g_gen.load()&&!g_quit.load()){
        parkAudioIfPaused();
        if(gen!=g_gen.load()||g_quit.load())break;
        AVPacket* p=aq.pop(); if(!p){if(aq.eof.load())break;continue;}
        auto dt0=av_gettime();
        if(avcodec_send_packet(ac,p)<0){av_packet_free(&p);continue;}
        av_packet_free(&p);
        while(avcodec_receive_frame(ac,fr)==0){
          double apts=fr->best_effort_timestamp==AV_NOPTS_VALUE?-1
            :fr->best_effort_timestamp*av_q2d(ic->streams[ai]->time_base);
          double spd=std::max(0.25,std::min(4.0,g_speed.load()));
          if(swr&&spd!=curSpeed){swr_free(&swr);}
          if(!swr){ AVChannelLayout outL=AV_CHANNEL_LAYOUT_STEREO;
            // Speed via resample rate: out 48000/spd samples per
            // content second, WASAPI still plays 48kHz, so audio
            // (and the master clock video follows) runs at spd.
            int outRate=(int)llround(48000.0/spd);
            if(swr_alloc_set_opts2(&swr,&outL,AV_SAMPLE_FMT_FLT,outRate,&fr->ch_layout,
                 (AVSampleFormat)fr->format,fr->sample_rate,0,nullptr)<0||!swr||swr_init(swr)<0){
              av_frame_unref(fr); continue; } curSpeed=spd; }
          int cap=swr_get_out_samples(swr,fr->nb_samples)+1024;
          std::vector<float> buf((size_t)cap*2); uint8_t* o=(uint8_t*)buf.data();
          int n=swr_convert(swr,&o,cap,(const uint8_t**)fr->data,fr->nb_samples);
          if(n>0&&haveAudio){
            {auto w0=av_gettime();
             // Gate cap 700ms TOTAL, not per packet. The cap was
             // per-packet (w0 reset every frame): gateOpen only
             // opens on the first video frame, so while that
             // frame was missing every audio packet waited the
             // full 700ms -- user log 2027-01-02 resume splice:
             // aPktsBeforeV=188, aq drained exactly 3 packets
             // per 2s perf line, aclock advanced 0.68s in 23s
             // wall, firstFrameMs=25473. One deadline for the
             // whole startup: after 700ms the gate expires open
             // and audio/clock run realtime whether or not the
             // first frame has arrived. Poster gate is a
             // nicety; audio must never crawl packet by packet.
             audioGate.armIfNeeded(gateOpen.load(),w0);
             while(audioGate.shouldWait(gateOpen.load(),av_gettime())&&gen==g_gen.load()&&!g_quit.load()){
               if(g_paused.load()){ parkAudioIfPaused();
                 audioGate.rearmAfterPause(av_gettime()); continue; }
               Sleep(5); }
             if(!gateOpen.load()&&gen==g_gen.load()&&!g_quit.load())
               gateOpen=true; // gate expired: total cap reached
             aGateMs+=(av_gettime()-w0)/1000;
             dt0+=av_gettime()-w0; } // gate wait is not decode time
            // Gen guard: a previous run's audio thread can wake
            // from the gate wait after a new load and emit a
            // stale first-audio (user log: duplicate first-audio
            // 3-5ms after load, real one 5.4s later).
            if(!wroteAudio&&apts>=0&&gen==g_gen.load()&&!g_quit.load()){
              char b[160];snprintf(b,sizeof b,"first-audio firstPts=%.3f firstAudioMs=%lld",apts,
                g_loadT0.load()?(long long)((av_gettime()-g_loadT0.load())/1000):-1LL);out(b);
              if(vi<0&&!started.exchange(true)){
                g_firstFrameAtUs=av_gettime(); g_firstFrameGen=gen;
                char b2[128];snprintf(b2,sizeof b2,"started 0x0 hwdec=none audio=1 firstFrameMs=%lld",
                  g_loadT0.load()?(long long)((av_gettime()-g_loadT0.load())/1000):-1LL);out(b2);} }
            // Hold the decoded buffer while paused instead of
            // feeding the device/clock after the pause call.
            parkAudioIfPaused();
            if(gen!=g_gen.load()||g_quit.load()){ av_frame_unref(fr); break; }
            was.write(buf.data(),n,gen); wroteAudio=true;
            if(apts>=0){
              // Heard content = frame end - WASAPI padding - stream
              // latency - resampler delay; +40ms display lead
              // (blit + DWM composition ~2 vsync at 60Hz).
              double heard=apts+(double)n*curSpeed/48000.0-was.paddingSec()*curSpeed
                -std::min(0.2,was.latencySec())*curSpeed
                -(swr?swr_get_delay(swr,48000)/48000.0*curSpeed:0)+0.040;
              audclk.setSmooth(heard,0.15); }
          }
          av_frame_unref(fr);
        }
        aDecMs+=(av_gettime()-dt0)/1000; aDecN++;
      }
      if(swr)swr_free(&swr); av_frame_free(&fr); g_audioActive=false; CoUninitialize();
    });
    if(vi<0){gateOpen=true; pictq.setEof();}
    out("step threads started");

    std::thread pth([&]{ auto lastPerf=av_gettime(); long long lastFrames=0,lastRead=0;
      // First perf ~0.5s in, then 2s cadence: diagnostics (and the
      // CI player.log gate) must see perf within the first seconds
      // of playback, not only after a full 2s interval. CI
      // 2026-12-30 app-host exited before any perf line existed.
      long long perfIntervalUs=500000;
      while(!perfStop.load()&&gen==g_gen.load()&&!g_quit.load()){
        Sleep(100); auto now=av_gettime();
        // position() must track playback between perf lines (the
        // progress bar / pause / speed checks poll it): refresh
        // every 100ms from the same sources perf reports.
        {double clk0=haveAudio?audclk.get():NAN;
         double pos0=lastRenderPts.load()>=0?lastRenderPts.load():(isnan(clk0)?-1:clk0);
         if(pos0>=0)g_posSec=pos0;}
        // Publish queue stock for the fragment indexer yield gate.
        if(gen==g_gen.load()){
          g_healthVq=(long long)vq.size(); g_healthAq=(long long)aq.size();
          g_healthHasVideo=vi>=0; g_healthGen=gen;
        }
        if(now-lastPerf<=perfIntervalUs)continue;
        perfIntervalUs=2000000;
        double el=(now-lastPerf)/1e6;
        double clk=haveAudio?audclk.get():NAN;
        char b[512];
        snprintf(b,sizeof b,"perf fps=%.1f frames=%lld drops=%lld aclock=%.2f hwdec=%s vq=%zu aq=%zu vqDrop=%lld aqDrop=%lld readKBps=%.0f vDecAvgMs=%.1f aDecAvgMs=%.1f transferFail=%lld renderAvgMs=%.1f renderFail=%lld vis=%d hidden=%d avclk=%.2f avdiff=%.3f rdiff=%.3f alat=%.3f apad=%.3f avErrSec=%.3f corr=%.3f render=%s",
          (frames.load()-lastFrames)/el,frames.load(),drops.load(),
          haveAudio?was.pos():-1,hw?"d3d11va":"software",vq.size(),aq.size(),
          vq.dropped.load(),aq.dropped.load(),(readBytes.load()-lastRead)/el/1024,
          vDecN.load()?(double)vDecMs.load()/vDecN.load():0,
          aDecN.load()?(double)aDecMs.load()/aDecN.load():0,
          g_transferFail.load(),
          g_renderN.load()?(double)g_renderMs.load()/g_renderN.load():0,
          g_renderFail.load(),(g_hwnd&&IsWindowVisible(g_hwnd))?1:0,g_hidden.load()?1:0,
          isnan(clk)?-1:clk,
          lastRenderPts.load()>=0&&!isnan(clk)?lastRenderPts.load()-clk:0,
          rDiffN.load()?(double)rDiffMs.load()/rDiffN.load()/1000.0:0,
          haveAudio?was.latencySec():0,haveAudio?was.paddingSec():0,
          !isnan(clk)&&lastRenderPts.load()>=0?clk-lastRenderPts.load():0,
          corrTotal.load(),g_renderPath.load()?"d3d11":"gdi");
        // position for the progress bar (appended fields)
        double posVal=lastRenderPts.load()>=0?lastRenderPts.load():(isnan(clk)?-1:clk);
        double fpsNom=25; if(vi>=0&&ic->streams[vi]->avg_frame_rate.num>0)
          fpsNom=av_q2d(ic->streams[vi]->avg_frame_rate);
        if(!(fpsNom>1&&fpsNom<240))fpsNom=25;
        {char pb[192];snprintf(pb,sizeof pb," pos=%.3f dur=%.3f seekable=%d bufSec=%.1f speed=%.2f paused=%d",
          posVal,g_durSec.load(),g_seekable.load(),vq.size()/fpsNom,g_speed.load(),g_paused.load()?1:0);
         strncat(b,pb,sizeof(b)-strlen(b)-1);}
        if(posVal>=0)g_posSec=posVal;
        out(b);
        if(haveAudio&&rDiffN.load()>10&&frames.load()>lastFrames){
          double err=(double)rDiffMs.load()/rDiffN.load()/1000.0;
          double sndPic=!isnan(clk)&&lastRenderPts.load()>=0?clk-lastRenderPts.load():0;
          char ab[160];snprintf(ab,sizeof ab,"av sync errSec=%.3f sound-picture=%.3f (audio master clock)",err,sndPic);out(ab);
        }
        lastPerf=now;lastFrames=frames.load();lastRead=readBytes.load();
        vDecMs=0;vDecN=0;aDecMs=0;aDecN=0;rDiffMs=0;rDiffN=0;
        if(!g_hidden.load())placeWindow();
        if(g_hwnd&&IsWindow(g_hwnd)&&!IsWindowVisible(g_hwnd)&&!g_hidden.load()){
          HWND par=GetParent(g_hwnd);
          if(!(par&&IsIconic(par))){out("window hidden while playing, re-show");placeWindow();}
        }
      }});

    // Demux loop (this thread): rebase to per-stream start_time,
    // absorb confirmed discontinuities, queue packets. Backpressure
    // pauses reading at ~8s queued; queues themselves never block.
    double lastDts[2]={NAN,NAN}, lastDur[2]={0.033,0.021}, shiftTotal[2]={0,0};
    AVPacket* pkt=av_packet_alloc();
    while(gen==g_gen.load()&&!g_quit.load()){
      while(g_paused.load()&&gen==g_gen.load()&&!g_quit.load())Sleep(20);
      // Startup: audio backpressure must never stop demux
      // before the first video packet/frame (user log aq~135
      // top, vq=0, frames=0 for seconds). Until started, only
      // the video queue caps reading; audio overflow drops
      // oldest in SampleQueue, so reading toward the video
      // data always progresses.
      while(gen==g_gen.load()&&!g_quit.load()&&
            (started.load()
              ? !DefaultLoadControl::shouldContinueLoading(vq.size(),aq.size())
              : (vi>=0&&vq.size()>DefaultLoadControl::maxBufferVideoSamples)))
        Sleep(20);
      if(gen!=g_gen.load()||g_quit.load())break;
      auto readT0=av_gettime();
      int r=av_read_frame(ic,pkt);
      // Longest single av_read_frame before the first video
      // packet: separates an IO/demuxer block (readBlockMs
      // huge, queue innocent) from queue/gate stalls in the
      // timing line. 2027-01-02: 188 audio packets queued in
      // <1s, then firstVPkt 23s later with aq never near its
      // cap and pre-started backpressure ignoring audio --
      // the wait was inside this call, not in our queues.
      if(tFirstVPkt.load()<0){
        long long rb=(av_gettime()-readT0)/1000;
        if(rb>readBlockMs.load())readBlockMs=rb; }
      if(r<0)break;
      readBytes+=pkt->size;
      if(pkt->stream_index==vi||pkt->stream_index==ai){
        int idx=pkt->stream_index==vi?0:1;
        AVRational tb=ic->streams[pkt->stream_index]->time_base;
        if(pkt->dts!=AV_NOPTS_VALUE)pkt->dts-=startTb[idx];
        if(pkt->pts!=AV_NOPTS_VALUE)pkt->pts-=startTb[idx];
        if(shiftTotal[idx]!=0){
          int64_t c=(int64_t)llround(shiftTotal[idx]/av_q2d(tb));
          if(pkt->dts!=AV_NOPTS_VALUE)pkt->dts-=c;
          if(pkt->pts!=AV_NOPTS_VALUE)pkt->pts-=c;
        }
        if(pkt->dts!=AV_NOPTS_VALUE){
          double dts=pkt->dts*av_q2d(tb);
          double dur=pkt->duration>0?pkt->duration*av_q2d(tb):lastDur[idx];
          if(!isnan(lastDts[idx])){
            double jump=dts-(lastDts[idx]+lastDur[idx]);
            if(jump<-2.0||jump>5.0){
              // Splice: shift this stream so content continues
              // from where it left off; the other stream shifts
              // by its own jump when its packets arrive.
              shiftTotal[idx]+=jump; corrTotal=shiftTotal[0]+shiftTotal[1];
              int64_t c=(int64_t)llround(jump/av_q2d(tb));
              pkt->dts-=c; if(pkt->pts!=AV_NOPTS_VALUE)pkt->pts-=c;
              dts-=jump;
              char b[160];snprintf(b,sizeof b,"ijkplayer discontinuity stream=%s shift=%.3f total=%.3f",
                idx?"audio":"video",jump,shiftTotal[idx]);out(b);
            }
          }
          lastDts[idx]=dts; lastDur[idx]=dur;
        }
        if(idx==0&&tFirstVPkt.load()<0){tFirstVPkt=msSinceLoad();lavio.statsFrozen=true;}
        if(idx==1){
          if(tFirstAPkt.load()<0)tFirstAPkt=msSinceLoad();
          if(tFirstVPkt.load()<0)aPktsBeforeV++;
        }
        // Before the first video packet, audio must not pile
        // up unbounded while demux hunts for video data: if
        // the hunt has already taken >1.5s of wall time and
        // 64+ audio packets (~1.4s) are queued, drop further
        // audio instead of queueing/decoding it, so demux
        // crosses the audio segment at full speed and the
        // clock does not run seconds ahead of the picture.
        // Fast audio-first fragments (whole fragment read in
        // <1.5s, the normal splice resume) keep every packet
        // and stay in sync -- no gap is created there.
        bool dropAudioBeforeV=idx==1&&vi>=0&&tFirstVPkt.load()<0&&
          aq.size()>=64&&tFirstAPkt.load()>=0&&
          msSinceLoad()-tFirstAPkt.load()>1500;
        if(dropAudioBeforeV)aDropBeforeV++;
        else{
          auto*c=av_packet_clone(pkt);
          if(c){ if(idx==0)vq.push(c,true); else aq.push(c,false); } }
      }
      av_packet_unref(pkt);
    }
    av_packet_free(&pkt); vq.setEof(); aq.setEof();
    if(gen==g_gen.load())g_healthEof=true; // indexer may finish freely now
    bool finite=durSec>0||isLocal; // local EOF never replays, even with unknown duration
    if(vth.joinable())vth.join();
    if(rth.joinable())rth.join();
    if(ath.joinable())ath.join();
    perfStop=true; if(pth.joinable())pth.join();
    pictq.clear();
    if(vc)avcodec_free_context(&vc); if(ac)avcodec_free_context(&ac);
    closeIc();
    if(gen==g_gen.load()&&!g_quit.load()){
      if(finite){ // VOD/file EOF: ended, never replay from start
        ended=true; g_posSec=durSec;
        char b[128];snprintf(b,sizeof b,"ended duration=%.3f",durSec);out(b); break;
      }
      out("error stream ended, reconnect");Sleep(300);retries++;
    }
  }
  if(gen==g_gen.load()&&!g_quit.load()&&!ended)
    out(fatalTimeout
        ?(isLocal?"error-final 打开文件超时：文件可能未下载完整、被其他程序占用，或磁盘太慢。可重试，或等下载完成再播"
                 :"error-final 打开网络视频超时：网络太慢或源无响应，可重试")
        :(isLocal?"error-final 无法打开或播放这个文件（格式不支持或文件已损坏）"
                 :"error-final 网络流多次重试后仍无法播放"));
}

// ---- N-API surface. Window created on the Electron main thread
// (same thread as the parent BrowserWindow); a child window on a
// separate UI thread deadlocks/crashes on init.
static std::thread g_playerThread;
static std::mutex g_playerMtx, g_loadMtx;
static void ensureWindow(HWND parent,bool hidden){ nlog("ensureWindow begin");
  g_parent=parent; g_hidden=hidden;
  if(g_hwnd&&IsWindow(g_hwnd)){
    if(hidden)ShowWindow(g_hwnd,SW_HIDE); else placeWindow(true); return; }
  HMODULE hMod=nullptr;
  GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS|GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,(LPCWSTR)&WndProc,&hMod);
  WNDCLASSW wc{}; wc.lpfnWndProc=WndProc; wc.hInstance=hMod;
  wc.hbrBackground=(HBRUSH)GetStockObject(BLACK_BRUSH); wc.lpszClassName=L"TytPlayerKernel";
  if(!RegisterClassW(&wc)&&GetLastError()!=ERROR_CLASS_ALREADY_EXISTS){
    char b[96];snprintf(b,sizeof b,"error RegisterClass failed %lu",(unsigned long)GetLastError());out(b);return;}
  RECT r; {std::lock_guard<std::mutex>lk(g_mtx); r=g_rect;}
  int w=r.right>0?r.right:640, h=r.bottom>0?r.bottom:360;
  POINT pt={r.left,r.top}; if(parent)ClientToScreen(parent,&pt);
  g_hwnd=CreateWindowExW(WS_EX_NOACTIVATE|WS_EX_TOOLWINDOW,L"TytPlayerKernel",L"",
    WS_POPUP|WS_VISIBLE,pt.x,pt.y,w,h,parent,nullptr,hMod,nullptr);
  if(!g_hwnd){char b[128];snprintf(b,sizeof b,"error CreateWindow failed %lu parent=%llu",
    (unsigned long)GetLastError(),(unsigned long long)(uintptr_t)parent);out(b);return;}
  // NOT EnableWindow(FALSE): disabled window sends clicks to the
  // parent frame, bypassing HTTRANSPARENT, killing UI buttons.
  ensureSubtitleWindow(parent);
  if(!hidden)placeWindow(true); else ShowWindow(g_hwnd,SW_HIDE);
  char b[64];snprintf(b,sizeof b,"hwnd %llu",(unsigned long long)(uintptr_t)g_hwnd);out(b);
  nlog("ensureWindow done");
}
// Synchronous stop: silence first, bump generation (interrupt
// callback aborts blocking open/read), join player thread.
static void stopPlayer(bool bumpGen=true){
  g_muted=true; if(bumpGen)g_gen++;
  CoInitializeEx(nullptr,COINIT_MULTITHREADED);
  {std::lock_guard<std::mutex>wk(g_wasMtx); if(g_wasObj.ok)g_wasObj.silence();}
  std::thread old;
  {std::lock_guard<std::mutex>lk(g_playerMtx); old=std::move(g_playerThread);}
  if(old.joinable())old.join();
  {std::lock_guard<std::mutex>wk(g_wasMtx); if(g_wasObj.ok)g_wasObj.reset();}
}
static bool getStr(napi_env env,napi_value v,std::string&outS){
  size_t len=0; if(napi_get_value_string_utf8(env,v,nullptr,0,&len)!=napi_ok)return false;
  outS.resize(len+1); size_t got=0;
  napi_get_value_string_utf8(env,v,outS.data(),len+1,&got); outS.resize(got); return true;
}
static double getNum(napi_env env,napi_value v){double d=0;napi_get_value_double(env,v,&d);return d;}
static napi_value jsInitImpl(napi_env env,napi_callback_info info){ nlog("jsInit begin");
  size_t argc=3; napi_value argv[3]; napi_get_cb_info(env,info,&argc,argv,nullptr,nullptr);
  if(argc<3){napi_throw_error(env,nullptr,"init(parentHwnd,hidden,cb) requires 3 args");return nullptr;}
  napi_valuetype t0,t2; napi_typeof(env,argv[0],&t0); napi_typeof(env,argv[2],&t2);
  if(t0!=napi_number||t2!=napi_function){napi_throw_error(env,nullptr,"init arg types invalid");return nullptr;}
  HWND parent=(HWND)(uintptr_t)(unsigned long long)getNum(env,argv[0]);
  bool hidden=false; napi_get_value_bool(env,argv[1],&hidden);
  {std::lock_guard<std::mutex>lk(g_tsfnMtx);
   if(!g_tsfn){ napi_value name=nullptr;
    napi_create_string_utf8(env,"ijkplayer-kernel",NAPI_AUTO_LENGTH,&name);
    // max_queue_size must hold a startup burst: with 1, the
    // nonblocking out() calls behind a queued line were dropped
    // (CI 53134589051: 'started' delivered, the 'step timing'
    // line right after it vanished; perf lines dropped the same
    // way made pause position jump on catch-up).
    if(!name||napi_create_threadsafe_function(env,argv[2],nullptr,name,0,4096,nullptr,nullptr,nullptr,callJs,&g_tsfn)!=napi_ok||!g_tsfn){
      g_tsfn=nullptr; napi_throw_error(env,nullptr,"create_threadsafe_function failed");return nullptr;}
    napi_unref_threadsafe_function(env,g_tsfn); }}
  g_quit=false; g_disposed=false;
  // Prewarm the D3D11VA device off the click path (see codec
  // segment note in ijkPlayerRun). Detached, once per process;
  // ensureHwDevice is mutex-guarded if a load races it.
  {static std::atomic<bool> hwPrewarmStarted{false};
   if(!hwPrewarmStarted.exchange(true))
     std::thread([]{ auto t0=av_gettime(); AVBufferRef* d=ensureHwDevice();
       char b[96];snprintf(b,sizeof b,"hwdec device prewarm ok=%d ms=%lld",d?1:0,
         (long long)((av_gettime()-t0)/1000));out(b); }).detach();}
  ensureWindow(parent,hidden);
  nlog("jsInit done");
  napi_value r; napi_get_undefined(env,&r); return r;
}
static napi_value jsLoadImpl(napi_env env,napi_callback_info info){ nlog("jsLoad begin");
  size_t argc=6; napi_value argv[6]; napi_get_cb_info(env,info,&argc,argv,nullptr,nullptr);
  if(argc<1){napi_throw_error(env,nullptr,"load(url) requires 1 arg");return nullptr;}
  std::string url;
  if(!getStr(env,argv[0],url)||url.empty()){napi_throw_error(env,nullptr,"load url invalid");return nullptr;}
  std::string prof; if(argc>=2)getStr(env,argv[1],prof);
  double seekSec=0; if(argc>=3)seekSec=getNum(env,argv[2]);
  std::string proxy; if(argc>=4)getStr(env,argv[3],proxy);
  // keepVisible: relay seek reopen keeps the last picture up
  // instead of flashing the loading UI; a fresh file load hides
  // the black popup until "started" so the renderer's
  // 正在打开/错误 UI is actually visible during a slow open.
  bool keepVisible=false; if(argc>=5)napi_get_value_bool(env,argv[4],&keepVisible);
  // cacheDir: data dir for the fragment-index cache
  // (fragmented-no-mfra exact duration/seek map, second open).
  std::string cacheDir; if(argc>=6)getStr(env,argv[5],cacheDir);
  {std::lock_guard<std::mutex>lk(g_curMtx); g_curUrl=url; g_curProfile=prof;
   if(!cacheDir.empty())g_cacheDir=cacheDir;}
  {std::lock_guard<std::mutex>lk(g_proxyMtx); g_proxyUrl=proxy;}
  g_profile=(prof.find("-hls")!=std::string::npos?2:0);
  g_paused=false; g_loadT0=av_gettime();
  // New source: never let position() report the previous file's
  // duration/seekable while this one is still opening.
  g_durSec=-1; g_seekable=0; g_posSec=seekSec>0?seekSec:0;
  {std::lock_guard<std::mutex>lk(g_subMtx); g_subText.clear();}
  clearLastFrame(); // new source: old frame must not be screenshot
  // Async stop+play on a loader thread: joining old threads on the
  // main thread froze the UI on every channel switch. Loader does
  // not join the player (that held g_loadMtx for all playback and
  // stop queued behind it forever, leaving residual sound).
  g_muted=true; g_hidden=!keepVisible; int gen=++g_gen;
  g_healthEof=false; g_healthVq=0; g_healthAq=0;
  std::thread([gen,url,seekSec]{ std::lock_guard<std::mutex>lk(g_loadMtx);
    auto stopT0=av_gettime(); stopPlayer(false);
    g_stopOldMs=(av_gettime()-stopT0)/1000;
    {char b[96];snprintf(b,sizeof b,"step stop-old done stopMs=%lld",(long long)((av_gettime()-stopT0)/1000));out(b);}
    if(gen!=g_gen.load()||g_quit.load())return;
    g_muted=false;
    {std::lock_guard<std::mutex>pk(g_playerMtx);
     g_playerThread=std::thread([gen,url,seekSec]{ nlog("player thread start"); ijkPlayerRun(gen,url,seekSec); nlog("player thread end"); });}
  }).detach();
  // placeWindow now respects g_hidden: fresh load hides the popup
  // (loading UI visible), keepVisible seek re-places the picture.
  placeWindow(true);
  napi_value r; napi_get_undefined(env,&r); return r;
}
// SEH wrappers: a native fault logs + throws, never kills the app
// silently. No C++ destructors in these frames (MSVC C2712).
static napi_value jsInit(napi_env env,napi_callback_info info){
  __try{ return jsInitImpl(env,info); }
  __except(EXCEPTION_EXECUTE_HANDLER){ char b[128];
    snprintf(b,sizeof(b),"SEH jsInit code=0x%08lX",(unsigned long)GetExceptionCode()); nlog(b);
    napi_throw_error(env,nullptr,b); return nullptr; }
}
static napi_value jsLoad(napi_env env,napi_callback_info info){
  __try{ return jsLoadImpl(env,info); }
  __except(EXCEPTION_EXECUTE_HANDLER){ char b[128];
    snprintf(b,sizeof(b),"SEH jsLoad code=0x%08lX",(unsigned long)GetExceptionCode()); nlog(b);
    napi_throw_error(env,nullptr,b); return nullptr; }
}
static napi_value jsRect(napi_env env,napi_callback_info info){
  size_t argc=4; napi_value argv[4]; napi_get_cb_info(env,info,&argc,argv,nullptr,nullptr);
  if(argc<4){napi_throw_error(env,nullptr,"rect(x,y,w,h) requires 4 args");return nullptr;}
  {std::lock_guard<std::mutex>lk(g_mtx);
   g_rect={(LONG)getNum(env,argv[0]),(LONG)getNum(env,argv[1]),(LONG)getNum(env,argv[2]),(LONG)getNum(env,argv[3])};}
  if(!g_hidden.load())placeWindow(true);
  napi_value r; napi_get_undefined(env,&r); return r;
}
static napi_value jsShow(napi_env env,napi_callback_info){ nlog("jsShow"); g_hidden=false;
  placeWindow(true);
  napi_value r; napi_get_undefined(env,&r); return r;
}
static napi_value jsHide(napi_env env,napi_callback_info){ nlog("jsHide"); g_hidden=true;
  if(g_hwnd&&IsWindow(g_hwnd))ShowWindow(g_hwnd,SW_HIDE);
  if(g_subHwnd&&IsWindow(g_subHwnd))ShowWindow(g_subHwnd,SW_HIDE);
  napi_value r; napi_get_undefined(env,&r); return r;
}
static napi_value jsVolume(napi_env env,napi_callback_info info){
  size_t argc=1; napi_value argv[1]; napi_get_cb_info(env,info,&argc,argv,nullptr,nullptr);
  double v=1; if(argc>=1)napi_get_value_double(env,argv[0],&v);
  g_volume=std::max(0.0,std::min(1.0,v));
  napi_value r; napi_get_undefined(env,&r); return r;
}
static napi_value jsMute(napi_env env,napi_callback_info info){
  size_t argc=1; napi_value argv[1]; napi_get_cb_info(env,info,&argc,argv,nullptr,nullptr);
  bool m=false; if(argc>=1)napi_get_value_bool(env,argv[0],&m); g_muted=m;
  // Mute only zeroes future writes (queued ~120ms drains). Calling
  // silence() here Stop+Reset the WASAPI client and nothing ever
  // Start()ed it again: unmute stayed silent, audio thread blocked
  // on a full buffer and aq grew unbounded (log 19:23 aclock=0).
  napi_value r; napi_get_undefined(env,&r); return r;
}
// seek(sec): reload current URL at offset. Full restart flushes
// queues/codecs/clocks by construction (same path as channel
// switch: mute, generation bump, join old threads, WASAPI reset),
// so no old audio/frames survive and A/V re-syncs from the target
// keyframe. Returns false when the source is not seekable.
static napi_value jsSeek(napi_env env,napi_callback_info info){
  size_t argc=1; napi_value argv[1]; napi_get_cb_info(env,info,&argc,argv,nullptr,nullptr);
  double sec=0; if(argc>=1)napi_get_value_double(env,argv[0],&sec);
  napi_value r;
  std::string url,prof;
  {std::lock_guard<std::mutex>lk(g_curMtx); url=g_curUrl; prof=g_curProfile;}
  if(url.empty()||!g_seekable.load()||sec<0){
    char b[128];snprintf(b,sizeof b,"seek target=%.3f rejected seekable=%d",sec,g_seekable.load());nlog(b);
    napi_get_boolean(env,false,&r); return r; }
  (void)prof; g_muted=true; g_hidden=false; g_paused=false; g_loadT0=av_gettime(); int gen=++g_gen;
  g_healthEof=false; g_healthVq=0; g_healthAq=0;
  std::thread([gen,url,sec]{ std::lock_guard<std::mutex>lk(g_loadMtx);
    auto stopT0=av_gettime(); stopPlayer(false);
    g_stopOldMs=(av_gettime()-stopT0)/1000;
    if(gen!=g_gen.load()||g_quit.load())return;
    g_muted=false;
    {std::lock_guard<std::mutex>pk(g_playerMtx);
     g_playerThread=std::thread([gen,url,sec]{ ijkPlayerRun(gen,url,sec); });}
  }).detach();
  placeWindow(true);
  napi_get_boolean(env,true,&r); return r;
}
static napi_value jsPosition(napi_env env,napi_callback_info){
  napi_value o; napi_create_object(env,&o);
  napi_value v;
  napi_create_double(env,g_posSec.load(),&v); napi_set_named_property(env,o,"position",v);
  napi_create_double(env,g_durSec.load(),&v); napi_set_named_property(env,o,"duration",v);
  napi_get_boolean(env,g_seekable.load()!=0,&v); napi_set_named_property(env,o,"seekable",v);
  return o;
}
static napi_value jsPause(napi_env env,napi_callback_info info){
  size_t argc=1; napi_value argv[1]; napi_get_cb_info(env,info,&argc,argv,nullptr,nullptr);
  bool p=false; if(argc>=1)napi_get_value_bool(env,argv[0],&p);
  if(p&&!g_paused.load()){
    // Synchronous freeze: bump epoch, set paused, wait until the
    // render+audio threads ack they are parked. After this call
    // returns, no frame presents and no audio feeds, so the
    // picture/sound/clock are truly frozen at the pause point.
    long long epoch=++g_pauseEpoch; g_paused=true;
    auto t0=av_gettime(); bool acked=false;
    while(av_gettime()-t0<1500000){
      bool rOk=!g_renderActive.load()||g_renderPauseAck.load()>=epoch;
      bool aOk=!g_audioActive.load()||g_audioPauseAck.load()>=epoch;
      if(rOk&&aOk){acked=true;break;}
      Sleep(5);
    }
    char b[128];snprintf(b,sizeof b,"pause 1 ack=%d ackMs=%lld renderActive=%d audioActive=%d",
      acked?1:0,(long long)((av_gettime()-t0)/1000),
      g_renderActive.load()?1:0,g_audioActive.load()?1:0);nlog(b);
  }else{
    g_paused=p; char b[64];snprintf(b,sizeof b,"pause %d",p?1:0);nlog(b);
  }
  napi_value r; napi_get_undefined(env,&r); return r;
}
static napi_value jsSpeed(napi_env env,napi_callback_info info){
  size_t argc=1; napi_value argv[1]; napi_get_cb_info(env,info,&argc,argv,nullptr,nullptr);
  double v=1; if(argc>=1)napi_get_value_double(env,argv[0],&v);
  g_speed=std::max(0.25,std::min(4.0,v));
  char b[64];snprintf(b,sizeof b,"speed %.2f",g_speed.load());nlog(b);
  napi_value r; napi_get_undefined(env,&r); return r;
}
static napi_value jsAspect(napi_env env,napi_callback_info info){
  size_t argc=1; napi_value argv[1]; napi_get_cb_info(env,info,&argc,argv,nullptr,nullptr);
  double v=0; if(argc>=1)napi_get_value_double(env,argv[0],&v);
  g_aspect=(int)std::max(0.0,std::min(3.0,v));
  napi_value r; napi_get_undefined(env,&r); return r;
}
static napi_value jsSubtitle(napi_env env,napi_callback_info info){
  size_t argc=1; napi_value argv[1]; napi_get_cb_info(env,info,&argc,argv,nullptr,nullptr);
  std::string utf8; if(argc>=1)getStr(env,argv[0],utf8);
  std::wstring wide;
  if(!utf8.empty()){
    int n=MultiByteToWideChar(CP_UTF8,0,utf8.c_str(),(int)utf8.size(),nullptr,0);
    if(n>0){wide.resize(n);MultiByteToWideChar(CP_UTF8,0,utf8.c_str(),(int)utf8.size(),wide.data(),n);}
  }
  {std::lock_guard<std::mutex>lk(g_subMtx); g_subText=wide;}
  drawSubtitle();
  napi_value r; napi_get_undefined(env,&r); return r;
}
// ---- 截图: encode the last presented native frame as PNG ----
// Runs on the JS thread from a ref clone, so playback/render are
// never blocked beyond the clone swap and the picture never
// flashes. D3D11VA frames are transferred back to NV12 first.
// Colour: sws colorspace details from the frame's own metadata
// (BT.709 / BT.601 by colorspace, limited/full by color_range;
// untagged HD defaults 709 limited, SD 601 limited -- the same
// guess players make), output full-range sRGB. External .srt
// subtitle text currently on screen IS drawn into the image
// (bottom-centre, white with dark outline, same look as the
// overlay); no subtitle showing -> clean frame.
static std::string screenshotImpl(const std::string& pathUtf8){
  AVFrame* fr=nullptr;
  { std::lock_guard<std::mutex>lk(g_lastMtx);
    if(g_lastFrame)fr=av_frame_clone(g_lastFrame); }
  if(!fr)return "err no-frame";
  AVFrame* sw=fr; AVFrame* tmp=nullptr;
  if(fr->format==AV_PIX_FMT_D3D11){
    tmp=av_frame_alloc(); tmp->format=AV_PIX_FMT_NV12;
    if(av_hwframe_transfer_data(tmp,fr,0)<0){
      av_frame_free(&tmp); av_frame_free(&fr); return "err hw-transfer"; }
    tmp->colorspace=fr->colorspace; tmp->color_range=fr->color_range;
    tmp->color_primaries=fr->color_primaries; tmp->color_trc=fr->color_trc;
    sw=tmp;
  }
  int W=sw->width,H=sw->height;
  if(W<=0||H<=0){ if(tmp)av_frame_free(&tmp); av_frame_free(&fr); return "err bad-size"; }
  // BGRA working buffer (GDI subtitle draw) -> RGB24 for PNG.
  std::vector<uint8_t> bgra((size_t)W*H*4);
  SwsContext* sws=sws_getContext(W,H,(AVPixelFormat)sw->format,W,H,
    AV_PIX_FMT_BGRA,SWS_BILINEAR,nullptr,nullptr,nullptr);
  if(!sws){ if(tmp)av_frame_free(&tmp); av_frame_free(&fr); return "err sws"; }
  int cs=sw->colorspace;
  if(cs==AVCOL_SPC_UNSPECIFIED||cs==AVCOL_SPC_RGB)
    cs=(H>=720)?AVCOL_SPC_BT709:AVCOL_SPC_SMPTE170M;
  const int* inv=sws_getCoefficients(cs==AVCOL_SPC_BT709?SWS_CS_ITU709:SWS_CS_ITU601);
  int srcRange=(sw->color_range==AVCOL_RANGE_JPEG)?1:0;
  sws_setColorspaceDetails(sws,inv,srcRange,
    sws_getCoefficients(SWS_CS_ITU709),1,0,1<<16,1<<16);
  uint8_t* dst[4]={bgra.data(),nullptr,nullptr,nullptr};
  int dstride[4]={W*4,0,0,0};
  sws_scale(sws,sw->data,sw->linesize,0,H,dst,dstride);
  sws_freeContext(sws);
  if(tmp)av_frame_free(&tmp);
  av_frame_free(&fr);
  // Burn the on-screen external subtitle, if any.
  std::wstring sub; { std::lock_guard<std::mutex>lk(g_subMtx); sub=g_subText; }
  if(!sub.empty()){
    HDC screen=GetDC(nullptr); HDC dc=CreateCompatibleDC(screen);
    BITMAPINFO bi{}; bi.bmiHeader.biSize=sizeof(BITMAPINFOHEADER);
    bi.bmiHeader.biWidth=W; bi.bmiHeader.biHeight=-H; bi.bmiHeader.biPlanes=1;
    bi.bmiHeader.biBitCount=32; bi.bmiHeader.biCompression=BI_RGB;
    void* bits=nullptr;
    HBITMAP bmp=CreateDIBSection(dc,&bi,DIB_RGB_COLORS,&bits,nullptr,0);
    if(bmp&&bits){
      memcpy(bits,bgra.data(),bgra.size());
      HGDIOBJ oldBmp=SelectObject(dc,bmp);
      int fontPx=(std::max)(18,(std::min)(64,H/16));
      HFONT font=CreateFontW(-fontPx,0,0,0,FW_BOLD,0,0,0,DEFAULT_CHARSET,
        OUT_DEFAULT_PRECIS,CLIP_DEFAULT_PRECIS,ANTIALIASED_QUALITY,
        DEFAULT_PITCH,L"Microsoft YaHei");
      HGDIOBJ oldFont=SelectObject(dc,font);
      SetBkMode(dc,TRANSPARENT);
      RECT tr{(int)(W*0.06),0,(int)(W*0.94),H};
      RECT calc=tr;
      DrawTextW(dc,sub.c_str(),-1,&calc,DT_CENTER|DT_WORDBREAK|DT_CALCRECT);
      int th=calc.bottom-calc.top;
      tr.top=(std::max)(2,H-th-(int)(H*0.04)); tr.bottom=tr.top+th;
      SetTextColor(dc,RGB(10,10,10));
      for(int dx=-2;dx<=2;dx+=2)for(int dy=-2;dy<=2;dy+=2){
        if(!dx&&!dy)continue; RECT o=tr; OffsetRect(&o,dx,dy);
        DrawTextW(dc,sub.c_str(),-1,&o,DT_CENTER|DT_WORDBREAK); }
      SetTextColor(dc,RGB(255,255,255));
      DrawTextW(dc,sub.c_str(),-1,&tr,DT_CENTER|DT_WORDBREAK);
      memcpy(bgra.data(),bits,bgra.size());
      SelectObject(dc,oldFont); DeleteObject(font);
      SelectObject(dc,oldBmp); DeleteObject(bmp);
    }
    DeleteDC(dc); ReleaseDC(nullptr,screen);
  }
  // PNG encode via libavcodec's png encoder (already linked).
  const AVCodec* enc=avcodec_find_encoder(AV_CODEC_ID_PNG);
  if(!enc)return "err no-png-encoder";
  AVCodecContext* cc=avcodec_alloc_context3(enc);
  if(!cc)return "err png-ctx";
  cc->width=W; cc->height=H; cc->pix_fmt=AV_PIX_FMT_RGB24;
  cc->time_base=AVRational{1,25};
  std::string result;
  AVFrame* rgb=av_frame_alloc(); AVPacket* pkt=av_packet_alloc();
  if(rgb&&pkt&&avcodec_open2(cc,enc,nullptr)>=0){
    rgb->format=AV_PIX_FMT_RGB24; rgb->width=W; rgb->height=H;
    if(av_frame_get_buffer(rgb,0)>=0){
      for(int y=0;y<H;y++){
        const uint8_t* srow=bgra.data()+(size_t)y*W*4;
        uint8_t* drow=rgb->data[0]+(size_t)y*rgb->linesize[0];
        for(int x=0;x<W;x++){
          drow[x*3+0]=srow[x*4+2]; drow[x*3+1]=srow[x*4+1]; drow[x*3+2]=srow[x*4+0];
        }
      }
      rgb->pts=0;
      if(avcodec_send_frame(cc,rgb)>=0&&avcodec_receive_packet(cc,pkt)>=0){
        int wn=MultiByteToWideChar(CP_UTF8,0,pathUtf8.c_str(),(int)pathUtf8.size(),nullptr,0);
        std::wstring wpath; if(wn>0){wpath.resize(wn);
          MultiByteToWideChar(CP_UTF8,0,pathUtf8.c_str(),(int)pathUtf8.size(),wpath.data(),wn);}
        HANDLE h=CreateFileW(wpath.c_str(),GENERIC_WRITE,0,nullptr,
          CREATE_ALWAYS,FILE_ATTRIBUTE_NORMAL,nullptr);
        if(h!=INVALID_HANDLE_VALUE){
          DWORD wr=0;
          bool ok=WriteFile(h,pkt->data,(DWORD)pkt->size,&wr,nullptr)&&wr==(DWORD)pkt->size;
          CloseHandle(h);
          if(ok){ char b[64]; snprintf(b,sizeof b,"ok %dx%d",W,H); result=b; }
          else result="err write";
        }else result="err create-file";
      }else result="err png-encode";
    }else result="err png-frame";
  }else result="err png-open";
  if(pkt)av_packet_free(&pkt);
  if(rgb)av_frame_free(&rgb);
  avcodec_free_context(&cc);
  char b[160]; snprintf(b,sizeof b,"screenshot %s sub=%d",result.c_str(),sub.empty()?0:1);
  nlog(b);
  return result;
}
static napi_value jsScreenshotImpl(napi_env env,napi_callback_info info){
  size_t argc=1; napi_value argv[1]; napi_get_cb_info(env,info,&argc,argv,nullptr,nullptr);
  std::string path; if(argc>=1)getStr(env,argv[0],path);
  std::string r=path.empty()?"err no-path":screenshotImpl(path);
  napi_value v; napi_create_string_utf8(env,r.c_str(),r.size(),&v); return v;
}
static napi_value jsScreenshot(napi_env env,napi_callback_info info){
  __try{ return jsScreenshotImpl(env,info); }
  __except(EXCEPTION_EXECUTE_HANDLER){ char b[128];
    snprintf(b,sizeof(b),"SEH jsScreenshot code=0x%08lX",(unsigned long)GetExceptionCode()); nlog(b);
    napi_value v; napi_create_string_utf8(env,"err seh",7,&v); return v; }
}
// Idle playlist prewarm: build the fragment-index cache for a
// local fragmented-no-mfra file before the user clicks it, so
// open hits exact duration/seek map immediately. Runs on its
// own thread at lowest priority; the indexer yields to any
// startup/playback (see fragIndexerYield prewarm mode).
// Non-fragmented / already-cached files log a skip line the
// controller uses to advance its queue.
static napi_value jsPrewarmIndexImpl(napi_env env,napi_callback_info info){
  size_t argc=2; napi_value argv[2]; napi_get_cb_info(env,info,&argc,argv,nullptr,nullptr);
  std::string path,cacheDir;
  if(argc>=1)getStr(env,argv[0],path);
  if(argc>=2)getStr(env,argv[1],cacheDir);
  napi_value r; napi_get_boolean(env,!path.empty(),&r);
  if(path.empty())return r;
  std::thread([path,cacheDir]{
    SetThreadPriority(GetCurrentThread(),THREAD_PRIORITY_LOWEST);
    LocalAvioState st; AVIOContext* pb=nullptr;
    if(!openLocalAvio(path,st,&pb,0,cacheDir)){
      out("frag index prewarm skip open-failed"); return; }
    if(!st.fragNoMfra()){
      out("frag index prewarm skip not-frag");
    }else if(st.fragDurExact){
      out("frag index prewarm cache-hit");
    }else{
      startFragIndexer(st,true);
    }
    if(pb)avio_context_free(&pb);
    closeLocalAvio(st);
  }).detach();
  return r;
}
static napi_value jsPrewarmIndex(napi_env env,napi_callback_info info){
  __try{ return jsPrewarmIndexImpl(env,info); }
  __except(EXCEPTION_EXECUTE_HANDLER){ char b[128];
    snprintf(b,sizeof(b),"SEH jsPrewarmIndex code=0x%08lX",(unsigned long)GetExceptionCode()); nlog(b);
    napi_value v; napi_get_boolean(env,false,&v); return v; }
}
static napi_value jsStop(napi_env env,napi_callback_info){ nlog("jsStop");
  clearLastFrame();
  g_hidden=true; g_muted=true; g_paused=false; g_gen++; g_seekable=0; g_posSec=-1; g_durSec=-1;
  {std::lock_guard<std::mutex>lk(g_subMtx); g_subText.clear();}
  if(g_subHwnd&&IsWindow(g_subHwnd))ShowWindow(g_subHwnd,SW_HIDE);
  std::thread([]{ CoInitializeEx(nullptr,COINIT_MULTITHREADED);
    std::lock_guard<std::mutex>wk(g_wasMtx); if(g_wasObj.ok)g_wasObj.silence(); }).detach();
  std::thread([]{ std::lock_guard<std::mutex>lk(g_loadMtx); stopPlayer(false); }).detach();
  if(g_hwnd&&IsWindow(g_hwnd))ShowWindow(g_hwnd,SW_HIDE);
  napi_value r; napi_get_undefined(env,&r); return r;
}
static napi_value jsDispose(napi_env env,napi_callback_info){
  if(g_disposed.exchange(true)){napi_value r0;napi_get_undefined(env,&r0);return r0;}
  clearLastFrame();
  g_quit=true; g_gen++;
  {std::lock_guard<std::mutex>lk(g_loadMtx); stopPlayer(false);}
  {std::lock_guard<std::mutex>lk(g_wasMtx); g_wasObj.shutdown();}
  {std::lock_guard<std::mutex>lk(g_presenter.m); g_presenter.releaseAll();}
  if(g_subHwnd&&IsWindow(g_subHwnd))DestroyWindow(g_subHwnd);
  g_subHwnd=nullptr;
  if(g_hwnd&&IsWindow(g_hwnd))DestroyWindow(g_hwnd);
  g_hwnd=nullptr;
  napi_threadsafe_function fn=nullptr;
  {std::lock_guard<std::mutex>lk(g_tsfnMtx); fn=g_tsfn; g_tsfn=nullptr;}
  if(fn)napi_release_threadsafe_function(fn,napi_tsfn_release);
  napi_value r; napi_get_undefined(env,&r); return r;
}
struct FnDef{const char*name;napi_callback cb;};
static bool registerOneImpl(napi_env env,napi_value exports,const FnDef&f){
  napi_value fn=nullptr;
  napi_status st=napi_create_function(env,f.name,NAPI_AUTO_LENGTH,f.cb,nullptr,&fn);
  if(st!=napi_ok||!fn)return false;
  return napi_set_named_property(env,exports,f.name,fn)==napi_ok;
}
static bool registerOne(napi_env env,napi_value exports,const FnDef&f){
  __try{ return registerOneImpl(env,exports,f); }
  __except(EXCEPTION_EXECUTE_HANDLER){ char b[192];
    snprintf(b,sizeof(b),"SEH napi export %s code=0x%08lX",f.name,(unsigned long)GetExceptionCode()); nlog(b);
    return false; }
}
static napi_value InitImpl(napi_env env,napi_value exports){
  nlog("napi Init begin");
  if(!env)return exports;
  if(!exports){ if(napi_create_object(env,&exports)!=napi_ok||!exports)return exports; }
  uint32_t ver=0; napi_get_version(env,&ver);
  HMODULE hm=nullptr;
  if(GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS|GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,(LPCWSTR)&InitImpl,&hm)&&hm){
    wchar_t p[MAX_PATH]={0}; GetModuleFileNameW(hm,p,MAX_PATH);
    wchar_t* slash=wcsrchr(p,L'\\'); if(slash)*slash=0;
    AddDllDirectory(p); // FFmpeg DLLs sit beside the .node
    nlog("napi Init AddDllDirectory ok");
  }
  FnDef fns[]={{"init",jsInit},{"load",jsLoad},{"rect",jsRect},{"show",jsShow},
            {"hide",jsHide},{"mute",jsMute},{"volume",jsVolume},{"pause",jsPause},
            {"speed",jsSpeed},{"aspect",jsAspect},{"subtitle",jsSubtitle},
            {"seek",jsSeek},{"position",jsPosition},{"screenshot",jsScreenshot},{"prewarmIndex",jsPrewarmIndex},
            {"stop",jsStop},{"dispose",jsDispose}};
  int ok=0; for(auto&f:fns) if(registerOne(env,exports,f)) ok++;
  char b[128];snprintf(b,sizeof(b),"napi exports ok=%d/%zu ver=%u",ok,sizeof(fns)/sizeof(fns[0]),ver);nlog(b);
  return exports;
}
static napi_value Init(napi_env env,napi_value exports){
  __try{ return InitImpl(env,exports); }
  __except(EXCEPTION_EXECUTE_HANDLER){ char b[128];
    snprintf(b,sizeof(b),"SEH napi Init code=0x%08lX",(unsigned long)GetExceptionCode()); nlog(b);
    return exports; }
}
// Context-aware registration: fresh env+exports on every load
// (legacy static registration AV'd under the renamed Electron exe).
NAPI_MODULE_INIT() {
  nlog("napi_register_module_v1 enter");
  return Init(env, exports);
}
