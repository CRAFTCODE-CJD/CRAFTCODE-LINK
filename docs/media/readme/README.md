# Public README media

The library-desktop.webp and library-tv.webp screenshots show the new game library in the application with synthetic cards, covers and a simulated backend. Regenerate with `LINK_QA_BROWSER=chrome LINK_QA_LIBRARY=1 LINK_LIBRARY_README=1 node tests/room-chat-browser.cjs`.

The other examples are real CRAFTCODE LINK UI examples recorded for the 0.7.30 documentation, intentionally labeled with their original version in the 0.7.32 README. The basic illustrated call, chat, group and Game LAN workflows remain the same; new transfer, mute, preview and connection-diagnostic controls are explained in the current text and built-in Help. All names, messages, file contents and illustrations shown belong to synthetic demonstration profiles. No personal installation, contact cards, keys, real conversations or network diagnostic details were captured. The files were exported without identifying metadata.

| Asset | What it shows |
| --- | --- |
| `chat.webp` | An isolated direct conversation with an image, a downloaded sample file and message acknowledgments. |
| `call.webp` | A media room receiving a synthetic demonstration screen with its session chat. The displayed media statistics describe this demo, not performance on a WAN. |
| `group.webp` | Group channels and navigation with demonstration members. |
| `lan.webp` | Game LAN and its match chat; no actual game match is being shown. |
| `call-demo.gif` | Accepted call, switch to private chat, return to room. Derived from the bundled `call.mp4` tutorial. |
| `lan-demo.gif` | Create Game LAN, invite a friend, accept and exchange messages. Derived from `lan.mp4`; the game adapter remains off. |

The source video examples are in `src/renderer/assets/tutorials/`. The official logo is `src/renderer/assets/craftlink.png`. Update the affected media whenever the corresponding shipped interface or workflow changes; use isolated demonstration profiles and verify the rendered images and animations before publishing.
