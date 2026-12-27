// Window-only capture for an already verified local LINK game. The worker
// owns WinRT + D3D, the main thread only sees leases on the output textures.
#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#define NAPI_VERSION 8
#include <windows.h>
#include <dwmapi.h>
#include <d3d11_4.h>
#include <dxgi1_2.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <node_api.h>
#include <array>
#include <algorithm>
#include <atomic>
#include <source_location>
#include <memory>
#include <mutex>
#include <thread>
#include <unordered_map>
#include <utility>
#include <cmath>

using namespace winrt;
using namespace winrt::Windows::Graphics::Capture;
using namespace winrt::Windows::Graphics::DirectX;
using namespace winrt::Windows::Graphics::DirectX::Direct3D11;
using Access = ::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess;

// MSVC encodes the temporary build directory in anonymous namespace type
// identities. Give the one translation unit a stable name for /Brepro builds.
namespace link_wgc {
// The Windows executable can be renamed by the packager. Resolve only the
// stable Node-API exports of the running executable, with no external DLLs.
#define FUNCTIONS(X) X(get_cb_info) X(get_value_uint32) X(get_value_bigint_uint64) \
 X(create_double) X(create_uint32) X(create_string_utf8) X(create_function) X(set_named_property) \
 X(create_threadsafe_function) X(call_threadsafe_function) X(release_threadsafe_function) \
 X(call_function) X(get_undefined) X(add_env_cleanup_hook) X(create_buffer_copy)
#define BIND(name) decltype(&napi_##name) fn_##name=nullptr;
FUNCTIONS(BIND)
#undef BIND
// Report only code locations, never process or window identifiers.
thread_local uint32_t stage=0;
void checked(HRESULT code,std::source_location where=std::source_location::current()){
    if(FAILED(code)){stage=where.line();check_hresult(code);}
}
struct Owner {
    uint32_t window=0, pid=0, tid=0;
    uint64_t created=0;
    handle process;
    HWND hwnd() const { return reinterpret_cast<HWND>(static_cast<uintptr_t>(window)); }
    bool valid() const {
        DWORD id=0;
        return process && WaitForSingleObject(process.get(),0)==WAIT_TIMEOUT &&
            GetAncestor(hwnd(),GA_ROOT)==hwnd() && GetWindowThreadProcessId(hwnd(),&id)==tid && id==pid;
    }
    void verify(){
        if(!window||!tid||!pid||pid==GetCurrentProcessId())throw hresult_access_denied();
        process.attach(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION|SYNCHRONIZE,FALSE,pid));
        FILETIME birth{},end{},kernel{},user{};
        if(!valid()||!GetProcessTimes(process.get(),&birth,&end,&kernel,&user)||
           (uint64_t(birth.dwHighDateTime)<<32 | birth.dwLowDateTime)!=created)throw hresult_access_denied();
    }
};

// WGC surfaces and DWM bounds are in physical pixels. Change only this
// capture worker's context, never the game or the Electron UI thread.
struct PhysicalPixels {
    DPI_AWARENESS_CONTEXT previous=SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    PhysicalPixels(){if(!previous)throw hresult_not_implemented();}
    ~PhysicalPixels(){SetThreadDpiAwarenessContext(previous);}
};

struct ClientArea {
    WINDOWINFO geometry{};
    RECT source{};
    int width=0,height=0;
    static bool read(HWND hwnd,WINDOWINFO& info){
        info.cbSize=sizeof(info);
        return GetWindowInfo(hwnd,&info)&&(info.dwStyle&WS_VISIBLE)&&!(info.dwStyle&WS_MINIMIZE);
    }
    bool same(const WINDOWINFO& info) const {
        return EqualRect(&geometry.rcWindow,&info.rcWindow)&&EqualRect(&geometry.rcClient,&info.rcClient)&&
            geometry.dwStyle==info.dwStyle&&geometry.dwExStyle==info.dwExStyle;
    }
    bool current(HWND hwnd) const {
        WINDOWINFO info{};
        return read(hwnd,info)&&same(info);
    }
    bool update(HWND hwnd,int w,int h){
        WINDOWINFO info{};
        if(!read(hwnd,info))return false;
        if(width==w&&height==h&&same(info))return true;
        // WINDOWINFO supplies both rectangles in the same screen space,
        // including negative origins. Some frames omit the invisible resize
        // margins. Never infer those margins from a nominal title-bar size.
        const auto fits=[&](const RECT& r){
            return int64_t(r.right)-r.left==w&&int64_t(r.bottom)-r.top==h;
        };
        RECT frame=info.rcWindow;
        if(!fits(frame)){
            if(FAILED(DwmGetWindowAttribute(hwnd,DWMWA_EXTENDED_FRAME_BOUNDS,&frame,sizeof(frame)))||
               !fits(frame)||frame.left<info.rcWindow.left||frame.top<info.rcWindow.top||
               frame.right>info.rcWindow.right||frame.bottom>info.rcWindow.bottom)return false;
        }
        const auto& c=info.rcClient;
        // Reject a partially visible or transitioning client instead of
        // clipping it and silently changing the meaning of pointer positions.
        if(c.left<frame.left||c.top<frame.top||c.right>frame.right||c.bottom>frame.bottom||
           int64_t(c.right)-c.left<2||int64_t(c.bottom)-c.top<2)return false;
        const RECT next={c.left-frame.left,c.top-frame.top,c.right-frame.left,c.bottom-frame.top};
        // A decoration change can leave ContentSize unchanged. The newest
        // queued frame may still contain the old caption. Require a second
        // matching sample before using the new coordinates in that case.
        const bool changed=width==w&&height==h&&!EqualRect(&source,&next);
        source=next;
        geometry=info;width=w;height=h;
        return !changed;
    }
};

struct Texture {
    handle nt;
    com_ptr<ID3D11Texture2D> surface;
    com_ptr<IDXGIKeyedMutex> gate;
    com_ptr<ID3D11VideoProcessorOutputView> view;
    uint32_t width=0,height=0;
    int64_t timestampUs=0;
};
struct Converter {
    com_ptr<ID3D11Device> device;
    com_ptr<ID3D11DeviceContext> context;
    com_ptr<ID3D11VideoDevice> video;
    com_ptr<ID3D11VideoContext> blit;
    com_ptr<ID3D11VideoProcessorEnumerator> formats;
    com_ptr<ID3D11VideoProcessor> processor;
    std::array<std::shared_ptr<Texture>,5> pool{};
    uint32_t srcW=0,srcH=0,width=0,height=0;
    RECT crop{};
    Converter(){
        checked(D3D11CreateDevice(nullptr,D3D_DRIVER_TYPE_HARDWARE,nullptr,
          D3D11_CREATE_DEVICE_BGRA_SUPPORT|D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
          nullptr,0,D3D11_SDK_VERSION,device.put(),nullptr,context.put()));
        context.as<ID3D11Multithread>()->SetMultithreadProtected(TRUE);
        video=device.as<ID3D11VideoDevice>();
        blit=context.as<ID3D11VideoContext>();
    }
    IDirect3DDevice runtimeDevice(){
        com_ptr<::IInspectable> result;
        checked(CreateDirect3D11DeviceFromDXGIDevice(device.as<IDXGIDevice>().get(),result.put()));
        return result.as<IDirect3DDevice>();
    }
    void configure(uint32_t w,uint32_t h,const RECT& src,uint32_t maxW,uint32_t maxH){
        const auto cw=uint32_t(src.right-src.left),ch=uint32_t(src.bottom-src.top);
        // Physical source <=8192 per axis, output <=2560. Integer ratios
        // keep the limiting axis exact before NV12's even-size alignment.
        uint32_t ow=std::min({cw,maxW,cw*maxH/ch})&~1u;
        uint32_t oh=std::min({ch,maxH,ch*maxW/cw})&~1u;
        if(!ow||!oh)throw hresult_invalid_argument();
        if(srcW==w&&srcH==h&&width==ow&&height==oh){
            if(!EqualRect(&crop,&src)){
                crop=src;
                blit->VideoProcessorSetStreamSourceRect(processor.get(),0,TRUE,&crop);
            }
            return;
        }
        srcW=w;srcH=h;width=ow;height=oh;
        // Active tickets retain the old textures independently.
        for(auto& slot:pool)slot.reset();
        formats=nullptr;processor=nullptr;
        D3D11_VIDEO_PROCESSOR_CONTENT_DESC spec{};
        spec.InputFrameFormat=D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
        spec.InputWidth=w;spec.InputHeight=h;spec.OutputWidth=width;spec.OutputHeight=height;
        spec.InputFrameRate=spec.OutputFrameRate={60,1};spec.Usage=D3D11_VIDEO_USAGE_OPTIMAL_SPEED;
        checked(video->CreateVideoProcessorEnumerator(&spec,formats.put()));
        checked(video->CreateVideoProcessor(formats.get(),0,processor.put()));
        RECT dst{0,0,LONG(width),LONG(height)};
        crop=src;
        blit->VideoProcessorSetStreamSourceRect(processor.get(),0,TRUE,&crop);
        blit->VideoProcessorSetStreamDestRect(processor.get(),0,TRUE,&dst);
        blit->VideoProcessorSetOutputTargetRect(processor.get(),TRUE,&dst);
        blit->VideoProcessorSetStreamAutoProcessingMode(processor.get(),0,FALSE);
        blit->VideoProcessorSetStreamFrameFormat(processor.get(),0,D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE);
        auto color=blit.as<ID3D11VideoContext1>();
        color->VideoProcessorSetStreamColorSpace1(processor.get(),0,DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709);
        color->VideoProcessorSetOutputColorSpace1(processor.get(),DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709);
    }
    std::shared_ptr<Texture> allocate(){
        auto t=std::make_shared<Texture>();
        t->width=width;t->height=height;
        D3D11_TEXTURE2D_DESC desc{};
        desc.Width=width;desc.Height=height;desc.Format=DXGI_FORMAT_NV12;
        desc.ArraySize=1;desc.MipLevels=1;desc.SampleDesc.Count=1;
        desc.BindFlags=D3D11_BIND_RENDER_TARGET|D3D11_BIND_SHADER_RESOURCE;
        desc.MiscFlags=D3D11_RESOURCE_MISC_SHARED_NTHANDLE|D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX;
        checked(device->CreateTexture2D(&desc,nullptr,t->surface.put()));
        t->gate=t->surface.as<IDXGIKeyedMutex>();
        D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC out{};
        out.ViewDimension=D3D11_VPOV_DIMENSION_TEXTURE2D;
        checked(video->CreateVideoProcessorOutputView(t->surface.get(),formats.get(),&out,t->view.put()));
        checked(t->surface.as<IDXGIResource1>()->CreateSharedHandle(nullptr,
            DXGI_SHARED_RESOURCE_READ|DXGI_SHARED_RESOURCE_WRITE,nullptr,t->nt.put()));
        return t;
    }
    std::shared_ptr<Texture> convert(ID3D11Texture2D* source){
        for(auto& slot:pool){
            if(slot&&slot.use_count()!=1)continue;
            if(!slot||slot->width!=width||slot->height!=height)slot=allocate();
            D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC in{};
            in.ViewDimension=D3D11_VPIV_DIMENSION_TEXTURE2D;
            com_ptr<ID3D11VideoProcessorInputView> view;
            checked(video->CreateVideoProcessorInputView(source,formats.get(),&in,view.put()));
            D3D11_VIDEO_PROCESSOR_STREAM stream{};
            stream.Enable=TRUE;stream.pInputSurface=view.get();
            const auto lock=slot->gate->AcquireSync(0,0);
            if(lock==WAIT_TIMEOUT)continue;
            if(lock!=S_OK)throw hresult_error(DXGI_ERROR_DEVICE_REMOVED);
            auto status=blit->VideoProcessorBlt(processor.get(),slot->view.get(),0,1,&stream);
            checked(slot->gate->ReleaseSync(0));
            checked(status);
            context->Flush();
            return slot;
        }
        return {}; // All leases busy. Never wait behind the encoder.
    }
};

struct Session {
    Owner owner;
    std::atomic<uint64_t> size{0};
    handle stop{CreateEventW(nullptr,TRUE,FALSE,nullptr)};
    napi_threadsafe_function signal=nullptr;
    std::thread worker;
    std::mutex guard;
    std::shared_ptr<Texture> latest;
    bool queued=false,waiting=false;
    uint32_t windowWaitMs=0;
    uint32_t failedAt=0;
    DWORD failure=0;
    bool stopping() const { return WaitForSingleObject(stop.get(),0)!=WAIT_TIMEOUT; }
    void cancel(){ SetEvent(stop.get()); }
    void send(std::shared_ptr<Texture> frame,DWORD error=0,bool pending=false){
        if(!signal)return;
        {
            std::lock_guard lock(guard);
            failedAt=stage;failure=error;waiting=pending;
            // Release any superseded GPU resource outside the lock. The
            // JS thread may be trying to pick up the most recent frame.
            latest.swap(frame);
            if(queued||stopping())return;
            queued=true;
        }
        const auto result=fn_call_threadsafe_function(signal,nullptr,napi_tsfn_nonblocking);
        if(result==napi_closing){
            // After napi_closing no more calls, even release, are allowed.
            signal=nullptr;cancel();
        }else if(result!=napi_ok){
            std::lock_guard lock(guard);
            queued=false;
        }
    }
    // A minimized window can still have WS_VISIBLE and a transient iconic
    // surface (160x28 at 100% DPI). Only the user may restore their window.
    bool waitForWindow(ULONGLONG until){
        while(!stopping()){
            if(!owner.valid())throw hresult_access_denied();
            if(IsWindowVisible(owner.hwnd())&&!IsIconic(owner.hwnd())){
                DWORD affinity=0;
                if(GetWindowDisplayAffinity(owner.hwnd(),&affinity)&&affinity!=WDA_NONE)
                    throw hresult_access_denied();
                return true;
            }
            if(GetTickCount64()>=until)throw hresult_canceled();
            if(WaitForSingleObject(stop.get(),25)!=WAIT_TIMEOUT)break;
        }
        return false;
    }
    void capture(){
        if(stopping())return;
        owner.verify();
        PhysicalPixels physical;
        if(!GraphicsCaptureSession::IsSupported())throw hresult_not_implemented();
        if(stopping())return;
        auto factory=get_activation_factory<GraphicsCaptureItem,IGraphicsCaptureItemInterop>();
        GraphicsCaptureItem item{nullptr};
        const auto opened=GetTickCount64();
        const auto until=opened+1250;
        // A borderless game may still be switching its presentation surface
        // after opening. Retry only a transient invalid window, never a denial.
        for(int attempt=0;;attempt++){
            if(!waitForWindow(until))return;
            const auto result=factory->CreateForWindow(owner.hwnd(),guid_of<GraphicsCaptureItem>(),put_abi(item));
            if(result!=E_INVALIDARG){checked(result);break;}
            // Some newly launched games have a valid HWND several seconds
            // before Windows can create its capture item. Only this call can
            // request extra time. No session, D3D device or capture yet.
            DWORD delay=80*(attempt+1);
            if(attempt>=2){
                const auto now=GetTickCount64(),deadline=opened+windowWaitMs;
                if(!windowWaitMs||now>=deadline||attempt>=26){checked(result);break;}
                if(attempt==2)send({},0,true);
                delay=static_cast<DWORD>(std::min<ULONGLONG>(deadline-now,500));
            }
            if(WaitForSingleObject(stop.get(),delay)!=WAIT_TIMEOUT)return;
        }
        if(stopping())return;
        // A refused window must never pay the GPU startup cost. Re-check
        // the original owner after opening the D3D device, before capture.
        Converter gpu;
        if(!waitForWindow(until))return;
        auto dims=item.Size();
        auto acceptable=[](auto d){return d.Width>1&&d.Height>1&&d.Width<=8192&&d.Height<=8192&&
            int64_t(d.Width)*d.Height<=33554432;};
        if(!owner.valid()||!acceptable(dims))throw hresult_access_denied();
        auto d=gpu.runtimeDevice();
        constexpr auto format=DirectXPixelFormat::B8G8R8A8UIntNormalized;
        auto pool=Direct3D11CaptureFramePool::CreateFreeThreaded(d,format,2,dims);
        auto available=std::make_shared<handle>(CreateEventW(nullptr,FALSE,FALSE,nullptr));
        auto closed=std::make_shared<handle>(CreateEventW(nullptr,TRUE,FALSE,nullptr));
        auto end=item.Closed(auto_revoke,[closed](auto&&,auto&&){SetEvent(closed->get());});
        auto ready=pool.FrameArrived(auto_revoke,[available](auto&&,auto&&){SetEvent(available->get());});
        auto session=pool.CreateCaptureSession(item);
        auto close=[&]{
            ready.revoke();end.revoke();
            gpu.context->ClearState();gpu.context->Flush();
            session.Close();pool.Close();
        };
        try {
            if(!stopping())stream(pool,session,gpu,d,dims,format,available,closed,acceptable);
        }catch(...){
            // Preserve a Windows denial even if teardown also fails.
            try{close();}catch(...){}
            throw;
        }
        close();
    }
    void stream(Direct3D11CaptureFramePool const& pool,GraphicsCaptureSession const& session,
                Converter& gpu,IDirect3DDevice const& d,auto dims,DirectXPixelFormat format,
                const std::shared_ptr<handle>& available,const std::shared_ptr<handle>& closed,auto acceptable){
        // Keep the system's visible capture border and cursor policy.
        session.StartCapture();
        HANDLE events[]={stop.get(),owner.process.get(),closed->get(),available->get()};
        int64_t next=0; // 100 ns units on the capture clock
        unsigned rebuilds=0;
        bool suspended=false;
        ClientArea client;
        ULONGLONG transitionUntil=0;
        auto transition=[&]{
            if(!transitionUntil)transitionUntil=GetTickCount64()+1800;
        };
        const int minimizedW=GetSystemMetrics(SM_CXMINIMIZED);
        const int minimizedH=GetSystemMetrics(SM_CYMINIMIZED);
        auto rebuild=[&]{
            // The compositor can replace its backing surface during a
            // minimize/restore even if ContentSize did not change.
            gpu.srcW=0;
            pool.Recreate(d,format,2,dims);
            next=0;
        };
        while(owner.valid()){
            auto wake=WaitForMultipleObjects(4,events,FALSE,500);
            if(wake!=WAIT_TIMEOUT&&wake!=WAIT_OBJECT_0+3)break;
            if(!owner.valid())break;
            const bool hidden=IsIconic(owner.hwnd())||!IsWindowVisible(owner.hwnd());
            if(hidden){
                suspended=true;transitionUntil=0;
            }else if(transitionUntil&&GetTickCount64()>=transitionUntil){
                // A stale or inconsistent capture never falls back to sending
                // the entire surface. Let the caller handle startup failure.
                throw hresult_error(HRESULT_FROM_WIN32(ERROR_INVALID_DATA));
            }
            if(wake==WAIT_TIMEOUT)continue;
            auto frame=pool.TryGetNextFrame();
            if(!frame)continue;
            auto extra=pool.TryGetNextFrame();
            if(extra){frame.Close();frame=std::move(extra);}
            auto current=frame.ContentSize();
            if(hidden||current.Width<2||current.Height<2||
               (current.Width<=minimizedW&&current.Height<=minimizedH)){
                if(!hidden)transition();
                suspended=true;frame.Close();continue;
            }
            if(!acceptable(current))throw hresult_invalid_argument();
            if(suspended||current.Width!=dims.Width||current.Height!=dims.Height){
                frame.Close();dims=current;suspended=false;
                transition();
                rebuild();
                continue;
            }
            // Avoid piling up samples on high-refresh monitors, allowing
            // normal scheduler jitter at 60 Hz. WebRTC also caps output FPS.
            const auto now=frame.SystemRelativeTime().count();
            if(now+30000<next){frame.Close();continue;}
            if(!client.update(owner.hwnd(),dims.Width,dims.Height)){
                transition();frame.Close();continue;
            }
            auto target=size.load();
            gpu.configure(dims.Width,dims.Height,client.source,uint32_t(target>>32),uint32_t(target));
            com_ptr<ID3D11Texture2D> source;
            checked(frame.Surface().as<Access>()->GetInterface(__uuidof(ID3D11Texture2D),source.put_void()));
            D3D11_TEXTURE2D_DESC desc{};
            source->GetDesc(&desc);
            std::shared_ptr<Texture> result;
            try{
                if(desc.Width<uint32_t(dims.Width)||desc.Height<uint32_t(dims.Height))
                    throw hresult_invalid_argument();
                result=gpu.convert(source.get());
            }catch(hresult_invalid_argument const&){
                // Drop just the stale frame. Never spin on unsupported
                // formats or retry permission errors and device removal.
                if(++rebuilds>2||!owner.valid())throw;
                source=nullptr;frame.Close();
                rebuild();
                continue;
            }
            frame.Close();
            if(!client.current(owner.hwnd())){transition();continue;}
            transitionUntil=0;
            if(result&&owner.valid()){
                rebuilds=0;stage=0;
                result->timestampUs=now/10;
                next=std::max<int64_t>(now-30000,next)+166666;
                send(std::move(result));
            }
        }
    }
    void run(){
        DWORD status=0;
        try{
            init_apartment(apartment_type::multi_threaded);
            try{capture();}catch(...){status=to_hresult();}
            // A standalone host can tear down the last MTA between two
            // captures. Never retain cached WinRT factories past that point.
            winrt::clear_factory_cache();
            uninit_apartment();
        }catch(...){status=to_hresult();}
        send({},status);
        if(signal)fn_release_threadsafe_function(signal,napi_tsfn_release);
    }
    void shutdown(){
        cancel();
        if(worker.joinable())worker.join();
    }
};

// Only the Electron main thread owns the live session and texture tickets.
// Outstanding GPU readers retain their texture even after a source switch.
Session* active=nullptr;
std::unordered_map<uint32_t,std::shared_ptr<Texture>> leases;
uint32_t counter=0;
napi_value number(napi_env env,uint32_t n){
    napi_value value=nullptr;fn_create_uint32(env,n,&value);return value;
}
void deliver(napi_env env,napi_value callback,void* context,void*){
    auto s=static_cast<Session*>(context);
    if(!env||!callback||s!=active||s->stopping())return;
    std::shared_ptr<Texture> t;
    uint32_t status,failedAt;
    bool waiting;
    {
        std::lock_guard lock(s->guard);
        t=std::move(s->latest);s->queued=false;status=s->failure;failedAt=s->failedAt;waiting=s->waiting;
    }
    napi_value self;
    fn_get_undefined(env,&self);
    if(waiting){
        napi_value marker;
        if(fn_create_string_utf8(env,"window-pending",NAPI_AUTO_LENGTH,&marker)!=napi_ok)return;
        napi_value args[]={number(env,0),number(env,0),number(env,0),marker};
        fn_call_function(env,self,callback,4,args,nullptr);
        return;
    }
    if(!t){
        napi_value args[]={number(env,0),number(env,status),number(env,failedAt)};
        fn_call_function(env,self,callback,3,args,nullptr);
        return;
    }
    if(leases.size()>=10||!s->owner.valid())return;
    HANDLE h=t->nt.get();
    napi_value buffer;
    if(fn_create_buffer_copy(env,sizeof(h),&h,nullptr,&buffer)!=napi_ok)return;
    do{++counter;}while(!counter||leases.count(counter));
    leases.emplace(counter,t);
    napi_value timestamp;
    fn_create_double(env,static_cast<double>(t->timestampUs),&timestamp);
    napi_value args[]={number(env,counter),number(env,t->width),number(env,t->height),buffer,timestamp};
    if(fn_call_function(env,self,callback,5,args,nullptr)!=napi_ok)leases.erase(counter);
}
void finalize(napi_env,void* data,void*){
    auto s=static_cast<Session*>(data);
    if(s==active)active=nullptr;
    s->shutdown();delete s;
}
void shutdown(void*){
    if(auto s=std::exchange(active,nullptr))s->shutdown();
}
bool dimensions(napi_env env,napi_value* args,uint64_t& size){
    uint32_t w,h;
    if(fn_get_value_uint32(env,args[0],&w)!=napi_ok||fn_get_value_uint32(env,args[1],&h)!=napi_ok||
       w<2||w>2560||h<2||h>1440)return false;
    size=(uint64_t(w)<<32)|h;
    return true;
}
napi_value start(napi_env env,napi_callback_info info){
    size_t count=8;napi_value args[8];bool exact=false;
    if(active||fn_get_cb_info(env,info,&count,args,nullptr,nullptr)!=napi_ok||(count!=7&&count!=8))return number(env,0);
    auto s=std::make_unique<Session>();
    auto& w=s->owner;
    uint64_t size;
    if(!s->stop||fn_get_value_uint32(env,args[0],&w.window)!=napi_ok||
       fn_get_value_uint32(env,args[1],&w.pid)!=napi_ok||fn_get_value_uint32(env,args[2],&w.tid)!=napi_ok||
       fn_get_value_bigint_uint64(env,args[3],&w.created,&exact)!=napi_ok||!exact||
       !dimensions(env,args+4,size))return number(env,0);
    s->size=size;
    if(count==8&&(fn_get_value_uint32(env,args[6],&s->windowWaitMs)!=napi_ok||
       s->windowWaitMs>11000))return number(env,0);
    napi_value name;
    fn_create_string_utf8(env,"LINK WGC",NAPI_AUTO_LENGTH,&name);
    if(fn_create_threadsafe_function(env,args[count-1],nullptr,name,1,1,s.get(),finalize,s.get(),deliver,&s->signal)!=napi_ok)
        return number(env,0);
    auto ptr=s.release();
    try{
        active=ptr;
        ptr->worker=std::thread([ptr]{ptr->run();});
    }catch(...){
        active=nullptr;
        fn_release_threadsafe_function(ptr->signal,napi_tsfn_abort);
        return number(env,0);
    }
    return number(env,1);
}
napi_value resize(napi_env env,napi_callback_info info){
    napi_value args[2];size_t n=2;uint64_t size;
    if(!active||active->stopping()||fn_get_cb_info(env,info,&n,args,nullptr,nullptr)!=napi_ok||n!=2||!dimensions(env,args,size))return number(env,0);
    active->size=size;return number(env,1);
}
// A runtime stop must never block Electron waiting for D3D / WinRT. Keep
// the sole worker registered until its TSFN finalizer, preventing a second
// capture or concurrent WinRT factory teardown. Environment shutdown still
// joins the worker before unloading the module.
napi_value stop(napi_env env,napi_callback_info){
    if(active)active->cancel();
    return number(env,1);
}
napi_value idle(napi_env env,napi_callback_info){return number(env,active?0:1);}
napi_value release(napi_env env,napi_callback_info info){
    size_t n=1;napi_value arg;uint32_t id;
    if(fn_get_cb_info(env,info,&n,&arg,nullptr,nullptr)==napi_ok&&n&&fn_get_value_uint32(env,arg,&id)==napi_ok)
        leases.erase(id);
    return number(env,uint32_t(leases.size()));
}
}
NAPI_MODULE_INIT(){
    using namespace link_wgc;
    HMODULE exe=GetModuleHandleW(nullptr);
#define RESOLVE(name) fn_##name=reinterpret_cast<decltype(fn_##name)>(GetProcAddress(exe,"napi_" #name));if(!fn_##name)return exports;
    FUNCTIONS(RESOLVE)
#undef RESOLVE
    if(fn_add_env_cleanup_hook(env,shutdown,nullptr)!=napi_ok)return exports;
    auto bind=[&](const char* name,napi_callback cb){
        napi_value fn;fn_create_function(env,name,NAPI_AUTO_LENGTH,cb,nullptr,&fn);fn_set_named_property(env,exports,name,fn);
    };
    fn_set_named_property(env,exports,"windowWait",number(env,1));
    bind("start",start);bind("stop",stop);bind("release",release);bind("resize",resize);bind("idle",idle);
    return exports;
}
