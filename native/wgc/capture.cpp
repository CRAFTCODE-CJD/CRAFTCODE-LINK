// Window-only capture for an already verified local LINK game. The worker
// owns WinRT + D3D, the main thread only sees leases on the output textures.
#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#define NAPI_VERSION 8
#include <windows.h>
#include <aclapi.h>
#include <accctrl.h>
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
#include <vector>
#include <cmath>

using namespace winrt;
using namespace winrt::Windows::Graphics::Capture;
using namespace winrt::Windows::Graphics::DirectX;
using namespace winrt::Windows::Graphics::DirectX::Direct3D11;
using Access = ::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess;

namespace {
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
    void configure(uint32_t w,uint32_t h,uint32_t maxW,uint32_t maxH){
        double scale=std::min({1.,double(maxW)/w,double(maxH)/h});
        uint32_t ow=uint32_t(w*scale)&~1u,oh=uint32_t(h*scale)&~1u;
        if(!ow||!oh)throw hresult_invalid_argument();
        if(srcW==w&&srcH==h&&width==ow&&height==oh)return;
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
        RECT src{0,0,LONG(w),LONG(h)},dst{0,0,LONG(width),LONG(height)};
        blit->VideoProcessorSetStreamSourceRect(processor.get(),0,TRUE,&src);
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

// Chromium/Electron hardens the browser process token with NO_READ_UP and
// NO_EXECUTE_UP. When LINK is elevated, WGC's CreateForWindow cannot inspect
// that token and returns E_ACCESSDENIED. Temporarily clear only those two bits
// for the single CreateForWindow call, then restore the exact original masks.
// capture() calls restore() explicitly and fails the capture if the token
// could not be restored, so a failure never leaves the browser token weakened
// silently. The destructor is only an emergency fallback for early exits.
struct TokenReadUpGuard {
    static constexpr DWORD bits=SYSTEM_MANDATORY_LABEL_NO_READ_UP|SYSTEM_MANDATORY_LABEL_NO_EXECUTE_UP;
    std::vector<std::pair<DWORD,DWORD>> saved; // (ACE index, original mask)
    bool active=false;
    bool adjust(bool remove){
        HANDLE token=nullptr;
        if(!OpenProcessToken(GetCurrentProcess(),TOKEN_QUERY|READ_CONTROL|WRITE_OWNER,&token))return false;
        PACL sacl=nullptr;PSECURITY_DESCRIPTOR sd=nullptr;bool ok=false;
        if(GetSecurityInfo(token,SE_KERNEL_OBJECT,LABEL_SECURITY_INFORMATION,nullptr,nullptr,nullptr,&sacl,&sd)==ERROR_SUCCESS&&sacl){
            bool changed=false;
            for(DWORD i=0;i<sacl->AceCount;i++){
                PACE_HEADER hdr=nullptr;
                if(!GetAce(sacl,i,reinterpret_cast<LPVOID*>(&hdr))||hdr->AceType!=SYSTEM_MANDATORY_LABEL_ACE_TYPE)continue;
                auto* ace=reinterpret_cast<PSYSTEM_MANDATORY_LABEL_ACE>(hdr);
                if(remove){
                    if((ace->Mask&bits)==0)continue;
                    saved.emplace_back(i,ace->Mask);
                    ace->Mask&=~bits;
                    changed=true;
                }else{
                    for(const auto& entry:saved)if(entry.first==i)ace->Mask=entry.second;
                }
            }
            if(changed||!remove)ok=SetKernelObjectSecurity(token,LABEL_SECURITY_INFORMATION,sd)!=0;
        }
        if(sd)LocalFree(sd);
        CloseHandle(token);
        return ok;
    }
    bool relax(){ if(active)return true; active=adjust(true); return active; }
    bool restore(){
        if(!active)return true;
        bool ok=adjust(false);
        if(ok)active=false;
        return ok;
    }
    ~TokenReadUpGuard(){ if(active){ restore(); } }
};

struct Session {
    Owner owner;
    std::atomic<uint64_t> size{0};
    handle stop{CreateEventW(nullptr,TRUE,FALSE,nullptr)};
    handle exited{CreateEventW(nullptr,TRUE,FALSE,nullptr)};
    napi_threadsafe_function signal=nullptr;
    std::thread worker;
    std::mutex guard;
    std::mutex joinGuard;
    std::atomic<bool> started{false};
    std::atomic<bool> workerDone{false};
    std::shared_ptr<Texture> latest;
    bool queued=false;
    uint32_t failedAt=0;
    DWORD failure=0;
    void send(std::shared_ptr<Texture> frame,DWORD error=0){
        std::lock_guard lock(guard);
        failedAt=stage;failure=error;latest=std::move(frame);
        if(!queued)queued=fn_call_threadsafe_function(signal,nullptr,napi_tsfn_nonblocking)==napi_ok;
    }
    void capture(){
        owner.verify();
        if(!GraphicsCaptureSession::IsSupported())throw hresult_not_implemented();
        Converter gpu;
        auto factory=get_activation_factory<GraphicsCaptureItem,IGraphicsCaptureItemInterop>();
        GraphicsCaptureItem item{nullptr};
        // A borderless game may still be switching its presentation surface
        // after opening. Retry only a transient invalid window, never a denial.
        bool relaxed=false;
        for(int attempt=0;;attempt++){
            if(!owner.valid())throw hresult_access_denied();
            auto result=factory->CreateForWindow(owner.hwnd(),guid_of<GraphicsCaptureItem>(),put_abi(item));
            if(result==E_ACCESSDENIED&&!relaxed){
                TokenReadUpGuard guard;
                if(guard.relax()){
                    relaxed=true;
                    item=nullptr;
                    result=factory->CreateForWindow(owner.hwnd(),guid_of<GraphicsCaptureItem>(),put_abi(item));
                    // Never keep going with a weakened browser token: if the
                    // exact original label masks cannot be restored, fail.
                    if(!guard.restore())throw hresult_access_denied();
                }
            }
            if(result!=E_INVALIDARG||attempt>=2){checked(result);break;}
            if(WaitForSingleObject(stop.get(),80*(attempt+1))!=WAIT_TIMEOUT)return;
        }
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
        // Keep the system's visible capture border and cursor policy.
        session.StartCapture();
        HANDLE events[]={stop.get(),owner.process.get(),closed->get(),available->get()};
        int64_t next=0; // 100 ns units on the capture clock
        unsigned rebuilds=0;
        bool suspended=false;
        auto rebuild=[&]{
            // The compositor can replace its backing surface during a
            // minimize/restore even if ContentSize did not change.
            gpu.srcW=0;
            pool.Recreate(d,format,2,dims);
            next=0;
        };
        while(owner.valid()){
            auto wake=WaitForMultipleObjects(4,events,FALSE,500);
            if(wake==WAIT_TIMEOUT){
                if(IsIconic(owner.hwnd()))suspended=true;
                continue;
            }
            if(wake!=WAIT_OBJECT_0+3||!owner.valid())break;
            auto frame=pool.TryGetNextFrame();
            if(!frame)continue;
            auto extra=pool.TryGetNextFrame();
            if(extra){frame.Close();frame=std::move(extra);}
            auto current=frame.ContentSize();
            if(IsIconic(owner.hwnd())||current.Width<2||current.Height<2){
                suspended=true;frame.Close();continue;
            }
            if(!acceptable(current))throw hresult_invalid_argument();
            if(suspended||current.Width!=dims.Width||current.Height!=dims.Height){
                frame.Close();dims=current;suspended=false;
                rebuild();
                continue;
            }
            // Avoid piling up samples on high-refresh monitors, allowing
            // normal scheduler jitter at 60 Hz. WebRTC also caps output FPS.
            const auto now=frame.SystemRelativeTime().count();
            if(now+30000<next){frame.Close();continue;}
            auto target=size.load();
            gpu.configure(dims.Width,dims.Height,uint32_t(target>>32),uint32_t(target));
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
            if(result&&owner.valid()){
                rebuilds=0;stage=0;
                result->timestampUs=now/10;
                next=std::max<int64_t>(now-30000,next)+166666;
                send(std::move(result));
            }
        }
        ready.revoke();end.revoke();session.Close();pool.Close();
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
        // Release the TSFN through a local copy: once `exited` is signalled the
        // main thread may join and delete this Session while the worker still
        // returns from the release call.
        napi_threadsafe_function sig=signal;
        send({},status);
        workerDone.store(true);
        SetEvent(exited.get());
        fn_release_threadsafe_function(sig,napi_tsfn_release);
    }
    // Bounded join: a worker stuck in a GPU/D3D call must not freeze the
    // Electron main thread (UI/quit) forever. Returns false when the worker
    // was detached and is still running (the caller then leaks the Session
    // instead of deleting memory the worker might still touch).
    bool shutdown(){
        SetEvent(stop.get());
        std::lock_guard lock(joinGuard);
        if(!started.load())return true;
        if(worker.joinable()){
            if(WaitForSingleObject(exited.get(),3000)==WAIT_OBJECT_0){ worker.join(); return true; }
            worker.detach();
            return false;
        }
        return workerDone.load();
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
    if(!env||!callback||s!=active)return;
    std::shared_ptr<Texture> t;
    uint32_t status;
    {
        std::lock_guard lock(s->guard);
        t=std::move(s->latest);s->queued=false;status=s->failure;
    }
    napi_value self;
    fn_get_undefined(env,&self);
    if(!t){
        napi_value args[]={number(env,0),number(env,status),number(env,s->failedAt)};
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
    if(s->shutdown())delete s; // hung worker: leak rather than UAF/freeze
}
void shutdown(void*){
    if(auto s=std::exchange(active,nullptr))s->shutdown(); // finalize deletes once joined
}
bool dimensions(napi_env env,napi_value* args,uint64_t& size){
    uint32_t w,h;
    if(fn_get_value_uint32(env,args[0],&w)!=napi_ok||fn_get_value_uint32(env,args[1],&h)!=napi_ok||
       w<2||w>2560||h<2||h>1440)return false;
    size=(uint64_t(w)<<32)|h;
    return true;
}
napi_value start(napi_env env,napi_callback_info info){
    size_t count=7;napi_value args[7];bool exact=false;
    if(active||fn_get_cb_info(env,info,&count,args,nullptr,nullptr)!=napi_ok||count!=7)return number(env,0);
    auto s=std::make_unique<Session>();
    auto& w=s->owner;
    uint64_t size;
    if(!s->stop||fn_get_value_uint32(env,args[0],&w.window)!=napi_ok||
       fn_get_value_uint32(env,args[1],&w.pid)!=napi_ok||fn_get_value_uint32(env,args[2],&w.tid)!=napi_ok||
       fn_get_value_bigint_uint64(env,args[3],&w.created,&exact)!=napi_ok||!exact||
       !dimensions(env,args+4,size))return number(env,0);
    s->size=size;
    napi_value name;
    fn_create_string_utf8(env,"LINK WGC",NAPI_AUTO_LENGTH,&name);
    if(fn_create_threadsafe_function(env,args[6],nullptr,name,1,1,s.get(),finalize,s.get(),deliver,&s->signal)!=napi_ok)
        return number(env,0);
    auto ptr=s.release();
    try{
        active=ptr;
        ptr->worker=std::thread([ptr]{ptr->run();});
        ptr->started.store(true);
    }catch(...){
        active=nullptr;
        fn_release_threadsafe_function(ptr->signal,napi_tsfn_abort);
        return number(env,0);
    }
    return number(env,1);
}
napi_value resize(napi_env env,napi_callback_info info){
    napi_value args[2];size_t n=2;uint64_t size;
    if(!active||fn_get_cb_info(env,info,&n,args,nullptr,nullptr)!=napi_ok||n!=2||!dimensions(env,args,size))return number(env,0);
    active->size=size;return number(env,1);
}
napi_value stop(napi_env env,napi_callback_info){shutdown(nullptr);return number(env,1);}
napi_value release(napi_env env,napi_callback_info info){
    size_t n=1;napi_value arg;uint32_t id;
    if(fn_get_cb_info(env,info,&n,&arg,nullptr,nullptr)==napi_ok&&n&&fn_get_value_uint32(env,arg,&id)==napi_ok)
        leases.erase(id);
    return number(env,uint32_t(leases.size()));
}
}
NAPI_MODULE_INIT(){
    HMODULE exe=GetModuleHandleW(nullptr);
#define RESOLVE(name) fn_##name=reinterpret_cast<decltype(fn_##name)>(GetProcAddress(exe,"napi_" #name));if(!fn_##name)return exports;
    FUNCTIONS(RESOLVE)
#undef RESOLVE
    if(fn_add_env_cleanup_hook(env,shutdown,nullptr)!=napi_ok)return exports;
    auto bind=[&](const char* name,napi_callback cb){
        napi_value fn;fn_create_function(env,name,NAPI_AUTO_LENGTH,cb,nullptr,&fn);fn_set_named_property(env,exports,name,fn);
    };
    bind("start",start);bind("stop",stop);bind("release",release);bind("resize",resize);
    return exports;
}
