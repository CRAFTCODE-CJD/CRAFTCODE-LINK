# HIDMaestro 2.4.2 — pin исходников (RP-01A.1)

**Статус:** исходники зафиксированы, лицензии/SBOM и best-effort сборка upstream выполнены. Драйвер не устанавливался, сертификаты/реестр/службы не менялись, собранные бинарники и установщики не запускались. Runtime-проверки (RP-01A.2/RP-01A.3) — NOT RUN.

## Pin

| Параметр | Значение |
|---|---|
| Репозиторий | https://github.com/hifihedgehog/HIDMaestro |
| Tag | `v2.4.2` (lightweight tag, указывает прямо на commit) |
| Commit | `17f87c8c9124943d4c3ca96e86848c240f4d2036` |
| Tree | `6316416b325a73ff5ad29943694323e47f5bf23a` |
| Дата коммита | 2026-11-30T18:15:11-05:00 (2026-11-30T23:15:11Z) |
| Снимок | `third-party-sources/HIDMaestro/` — 1183 файла, 31 295 287 байт, побайтно совпадает с git-блобами commit (1183/1183) |

В снимок входят все отслеживаемые upstream файлы (исходники, `LICENSE`, `README.md`, `sdk/HIDMaestro.Core/THIRD-PARTY-NOTICES.txt`, `profiles/`, `driver/`, `scripts/`, `docs/`, `test/`, `tools/`, `example/`, `.github/`), **без `.git`**, собранных бинарников, драйверных пакетов и сертификатов. Внутри снимка файлы не изменялись и не добавлялись.

## Проверка

- `git ls-remote` и GitHub API подтвердили `refs/tags/v2.4.2 -> 17f87c8c...`, tree `6316416b...`; `main`/HEAD на дату проверки — `5cf23115...` (не использовался).
- Снимок получен через `git -c core.autocrlf=false archive --format=tar` и сверен по git blob SHA-1 с `git ls-tree -r HEAD`: расхождений нет.
- SHA-256 всех 1183 файлов: `docs/evidence/RP-01A/hidmaestro-source-SHA256SUMS.txt`.
- Машиночитаемый манифест/SBOM: `docs/evidence/RP-01A/hidmaestro-source-manifest.json`.
- Свидетельства сборки: `docs/evidence/RP-01A/hidmaestro-build-evidence.json`.
- Отчёт этапа: `docs/RP-01A_HIDMAESTRO_SOURCE_RU.md`.

## Ключевые хэши (SHA-256)

| Файл | Байт | SHA-256 |
|---|---:|---|
| `LICENSE` (MIT + вводный текст, сохранён целиком) | 1428 | `1b637c35922ac7a519d208afb8b45e278597d896f7ff799eff375f0753470790` |
| `README.md` | 107893 | `1ab996f22c61487f881f7444995ded427aef257bf4e89a7351e2673571eefa73` |
| `sdk/HIDMaestro.Core/THIRD-PARTY-NOTICES.txt` | 5765 | `5a888aeec7796d64c5071352ca7035e6fc6df94ac46d11300490ddeea244e621` |
| `sdk/HIDMaestro.Core/HIDMaestro.Core.csproj` | 15593 | `70694bd6ef8f1e5715c846e8cc3c4d4ac0610bf0322f2441f3cb40a6009568bd` |
| `Directory.Build.props` | 2842 | `8372b63b5427a97338507b7fa4ac1abdecea3e8c14865cb552d3633e646ab691` |
| `global.json` | 111 | `20c93ca7812d0a9825eef71217156f95ab2f4fe5aadfeb22ebc1c24b630018d3` |

## Важные ограничения

- `HIDMaestro-v2.4.2.zip` — релизный артефакт (32 101 064 байт, SHA-256 `3ad70c8e93a8984eb340faab3cbc72549432971cb8677b9c5eae5faa51a15f36`), **не исходники**; не запускался.
- Сборка upstream с `HMSkipArm64=true` и `HMSkipUsbip=true` прошла (x64 UMDF2, без ARM64 и USB/IP), но `scripts/build_all.cmd` всё равно собирает и встраивает OpenVR-драйвер (`HasOpenVrDriver=True`), который вне утверждённого объёма и должен быть исключён из поставки.
- В `HIDMaestro.Core.dll` встраиваются все 344 профиля и 9 моделей; 26 профилей содержат HID-дескрипторы, совпадающие с `profiles/scraped_descriptors.json` из GPL-3.0/неустановленных источников. Это не покрыто MIT/THIRD-PARTY-NOTICES и требует юридической проверки или allowlist профилей.
- Исходники содержат auto-install/prewarm логику (`HMContext` конструктор, `DeviceOrchestrator.EnsureGameInputService` и др.). **Не создавать `HMContext` и не запускать consumers до RP-01A.2.**
