// Opt-in local two-dimensional co-op test board. It reads no physical data
// into the test log. Each validated test button lights a player tile.
#include "../native/play/sdk/link_pads.hpp"
#include <cstdio>
#include <thread>
#include <cstdlib>
#include <string>
#include <iostream>

static craftcode::LinkPads pads;
static int lights = 0;
static LRESULT CALLBACK Board(HWND hwnd, UINT msg, WPARAM w, LPARAM l) {
    LRESULT result{};
    if(pads.message(hwnd,msg,w,l,result)) return result;
    switch(msg) {
        case WM_TIMER: {
            int mask=0;
            for(DWORD slot=0;slot<4;++slot){
                XINPUT_STATE local{}, v{};
                if(XInputGetState(slot,&local)==ERROR_DEVICE_NOT_CONNECTED && pads.read(slot,v)==ERROR_SUCCESS &&
                   v.Gamepad.wButtons==XINPUT_GAMEPAD_A && v.Gamepad.sThumbLY==7000 && v.Gamepad.bRightTrigger==200)
                    mask |= 1<<slot;
            }
            if(lights!=mask){
                lights=mask;
                InvalidateRect(hwnd,nullptr,FALSE);
                UpdateWindow(hwnd);
                std::cout << "lights " << mask << std::endl;
            }
            return 0;
        }
        case WM_KEYDOWN: case WM_KEYUP:
            if(w==VK_RIGHT) std::cout<<(msg==WM_KEYDOWN?"right":"released")<<std::endl;
            return 0;
        case WM_PAINT: {
            PAINTSTRUCT ps{};
            HDC dc=BeginPaint(hwnd,&ps);
            for(unsigned i=0;i<4;i++){
                LONG x=static_cast<LONG>(i)*88;
                RECT box{x,0,x+85,104};
                HBRUSH b=CreateSolidBrush(lights&(1<<i)?RGB(81,205,186):RGB(23,39,58));
                FillRect(dc,&box,b); DeleteObject(b);
            }
            EndPaint(hwnd,&ps); return 0;
        }
        case WM_DESTROY: PostQuitMessage(0);return 0;
        default: return DefWindowProcW(hwnd,msg,w,l);
    }
}
int main(){
    if(!GetEnvironmentVariableW(L"LINK_QA_GAME", nullptr,0))return 2;
    WNDCLASSW cls{};cls.hInstance=GetModuleHandleW(nullptr);cls.lpfnWndProc=Board;
    cls.lpszClassName=L"LINK.PlayTest";cls.hCursor=LoadCursorW(nullptr,IDC_ARROW);
    if(!RegisterClassW(&cls))return 3;
    HWND hwnd=CreateWindowW(cls.lpszClassName,L"LINK | Four lights | QA",WS_POPUP,
                             135,145,352,104,nullptr,nullptr,cls.hInstance,nullptr);
    if(!hwnd||!pads.attach(hwnd))return 4;
    ShowWindow(hwnd,SW_SHOW);UpdateWindow(hwnd);
    SetTimer(hwnd,1,16,nullptr);
    std::cout<<"window "<<reinterpret_cast<UINT_PTR>(hwnd)<<std::endl;
    std::thread([hwnd](){
        std::string line;
        while(std::getline(std::cin,line)){}
        PostMessageW(hwnd,WM_CLOSE,0,0);
    }).detach();
    MSG item{};
    while(GetMessageW(&item,nullptr,0,0)>0){TranslateMessage(&item);DispatchMessageW(&item);}
    return 0;
}
