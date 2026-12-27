// Read-only standalone diagnostic. Never initialize devices or send input.
// VS Developer Command Prompt: cl /std:c++20 /EHsc play-controller-capability.cpp windowsapp.lib advapi32.lib
#include <windows.h>
#include <winrt/Windows.Foundation.Metadata.h>
#include <winrt/Windows.UI.Input.Preview.Injection.h>
#include <cstdio>

int main(){
    using namespace winrt;
    using namespace Windows::UI::Input::Preview::Injection;
    HANDLE token{};
    if(!OpenProcessToken(GetCurrentProcess(),TOKEN_QUERY,&token))return 1;
    TOKEN_ELEVATION elevation{};
    DWORD size{};
    BOOL read=GetTokenInformation(token,TokenElevation,&elevation,sizeof(elevation),&size);
    CloseHandle(token);
    if(!read||elevation.TokenIsElevated)return 2;
    std::puts("Unprivileged desktop process");
    try{
        init_apartment(apartment_type::multi_threaded);
        constexpr auto cls=L"Windows.UI.Input.Preview.Injection.InputInjector";
        using Windows::Foundation::Metadata::ApiInformation;
        auto api=ApiInformation::IsMethodPresent(cls,L"InitializeGamepadInjection");
        std::printf("Gamepad API present: %d\n",int(api));
        if(!api)return 3;
        for(bool scoped : {true,false}){
            std::printf("%s factory: ",scoped?"AppBroadcast":"System");
            try{
                auto probe=scoped?InputInjector::TryCreateForAppBroadcastOnly():InputInjector::TryCreate();
                std::puts(probe?"object":"unavailable");
            }catch(hresult_error const& e){
                std::printf("unavailable (%08X)\n",unsigned(e.code()));
            }
        }
        uninit_apartment();
    }catch(hresult_error const&){return 4;}
    std::puts("No device, no input. XInput visibility not tested.");
    return 0;
}
