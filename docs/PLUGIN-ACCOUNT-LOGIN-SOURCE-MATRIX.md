# Official account-login declaration evidence (A2A v3.7.4)

Scope: the frozen official catalog lists 35 agent + 5 web plugins; 8 collectors and 3 scheduled tasks are excluded. Catalog revision 2996 does not declare login methods. Here 26 exact release tags were available in the upstream plugin source repository; 14 tag matches were not established. This is static source evidence, **not** a package-signature, runtime, or successful-login test. No provider login, real credentials, or package execution. Never generate the live selector from this table.

Methods are identified by the original numeric index, not by array position. Entries in this table are sorted by identity only. In A2A, the API category may mean manual input, JSON or even password sign-in; use the actual declared label. “Desktop” includes the SDK desktop helper; server capability/consent must be considered separately.

| Provider | Fixed release | Source-declared method identities | Verified detail |
|---|---|---|---|
| accio | 0.1.4 | [0 oauth / 1 API / 2 API](https://github.com/ProvidersPlugin/Agent2Providers/blob/5b65b8974db0565e2e177b81bc824e31604d5dd7/wasm/accio/src/login.rs#L17) | — |
| accio-cn | 0.1.4 | [0 oauth / 1 API / 2 API](https://github.com/ProvidersPlugin/Agent2Providers/blob/4aa72aba870ba3bbb79083fe4c7143fcb2dd7369/wasm/accio/src/login.rs#L17) | Uses shared Accio methods plus China-specific labels/instructions. |
| antigravity | 0.1.8 | [0 oauth / 1 API](https://github.com/ProvidersPlugin/Agent2Providers/blob/0570ec2cf191e05ee185d0a057f3a9518256bb39/wasm/antigravity/src/i18n.rs#L77) | External browser, callback input is code (not URL). Manual form is separate. |
| astudio | 0.1.3 | [0 desktop / 1 oauth / 2 API / 3 SMS / 4 API](https://github.com/ProvidersPlugin/Agent2Providers/blob/370c6cac83da1df6f7da3888a2568e2efd900f31/wasm/astudio/src/i18n.rs#L26) | Display order 3, 1, 2, 4, 0; do not sort by index. |
| atomcode | 0.1.2 | Not verified at this source tag | — |
| autoclaw | 0.1.5 | [0 SMS / 1 API / 2 API / 3 desktop](https://github.com/ProvidersPlugin/Agent2Providers/blob/c960b43400ddf209947a050ea961bbc8076dd220/wasm/autoclaw/src/login_methods.rs#L43) | — |
| autoclaw-intl | 0.1.5 | [0 oauth / 2 API / 3 API / 4 desktop](https://github.com/ProvidersPlugin/Agent2Providers/blob/cb21dd9ffc2b5a74651e930a3109c48ed2b4b787/wasm/autoclaw-intl/src/login_methods.rs#L13) | Sparse identity: no index 1. |
| catpaw | 0.1.2 | Not verified at this source tag | — |
| chatglm | 0.1.4 | Not verified at this source tag | — |
| cline-free | 0.1.2 | Not verified at this source tag | — |
| codar | 0.1.5 | [0 oauth / 1 SMS / 2 API / 3 API / 4 desktop](https://github.com/ProvidersPlugin/Agent2Providers/blob/069057623f9c75e514629a738ae447c3a6784ea1/wasm/codar/src/login_methods.rs#L14) | 0 QR login; 1 SMS with a human challenge; 2 manual; 3 JSON; 4 desktop. Unsupported SMS challenge must not hide unrelated methods. |
| codearts | 0.1.3 | Not verified at this source tag | — |
| commandcode | 0.1.2 | Not verified at this source tag | — |
| deepseek-web | 0.1.2 | Not verified at this source tag | — |
| doubaowork | 0.1.5 | [0 API / 1 API / 2 oauth / 3 desktop](https://github.com/ProvidersPlugin/Agent2Providers/blob/c6a37c6ae796a8a47aaaf74226727392e2dec7cc/wasm/doubaowork/src/login_methods.rs#L9) | Embedded-only plugin browser, callback input code. Disable if no suitable host. |
| dumate | 0.1.4 | [0 API / 1 API / 2 oauth / 3 desktop](https://github.com/ProvidersPlugin/Agent2Providers/blob/8e7ef5d7a9fe678fc802726873f6dbbb20db5066/wasm/dumate/src/login.rs#L20) | Plugin browser, callback URL. |
| kiro | 0.1.3 | [0 oauth / 1 desktop / 2 API / 3 API](https://github.com/ProvidersPlugin/Agent2Providers/blob/4fdbea8c888b949dcd161d428ff1db0b1d39c2ef/wasm/kiro/src/login_methods.rs#L8) | OAuth option contains portal / Builder ID / enterprise selector; organization URL and region are enterprise-only. 2 is API key; 3 JSON. |
| kuku | 0.1.4 | [0 oauth / 1 API / 2 API / 3 desktop](https://github.com/ProvidersPlugin/Agent2Providers/blob/888112b3b0f51ac5d4415ad12128a6ef802da748/wasm/kuku/src/login.rs#L16) | Plugin browser, callback URL. |
| lobsterai | 0.1.2 | Not verified at this source tag | — |
| loomy | 0.1.3 | [0 SMS / 1 API / 2 API / 3 desktop / 4 API](https://github.com/ProvidersPlugin/Agent2Providers/blob/2a40ac3f3eae544d9cb0d8ba71266c23134f124b/wasm/loomy/src/sms_methods.rs#L17) | 0 SMS; 1 manual; 2 JSON; 3 local desktop; 4 password. Five entries, not the three entries in AIGX’s synthetic fixture. |
| modelscope | 0.1.3 | [0 API / 1 API](https://github.com/ProvidersPlugin/Agent2Providers/blob/845d3ce6e70126050b47d7fda6e2c54b95c64759/wasm/modelscope/src/provider/login.rs#L48) | — |
| modelscope-intl | 0.1.3 | [0 API / 1 API](https://github.com/ProvidersPlugin/Agent2Providers/blob/0811b25a390d49f933a8577c337e77b26eb76cfc/wasm/modelscope/src/provider/login.rs#L48) | Uses shared ModelScope provider via #[path]; region remains distinct. |
| monkeycode | 0.1.3 | [0 API / 1 oauth / 2 API](https://github.com/ProvidersPlugin/Agent2Providers/blob/61508d64e9b22e3d23d9d8356a5b1ed3af871b06/wasm/monkeycode/src/login.rs#L98) | — |
| monkeycode-intl | 0.1.3 | [0 API / 1 oauth / 2 API](https://github.com/ProvidersPlugin/Agent2Providers/blob/d7e83542fb465793978bf6dc8bfa365a6e563674/wasm/monkeycode-intl/src/login.rs#L98) | — |
| officeace | 0.1.4 | [0 oauth / 1 API / 2 API](https://github.com/ProvidersPlugin/Agent2Providers/blob/557cd0044138da69fb98401792a2dbecf6766746/wasm/officeace/src/login_methods.rs#L13) | — |
| orcaterm | 0.1.2 | Not verified at this source tag | — |
| qoder | 0.1.2 | Not verified at this source tag | — |
| qoder-intl | 0.1.2 | Not verified at this source tag | — |
| quwork | 0.1.3 | [0 desktop / 1 API](https://github.com/ProvidersPlugin/Agent2Providers/blob/7b21e940d1e5a5e821f26e04a4238a957335b156/wasm/quwork/src/i18n.rs#L25) | — |
| qwenwork | 0.1.2 | Not verified at this source tag | — |
| qwenwork-intl | 0.1.3 | [0 oauth / 1 API / 2 API](https://github.com/ProvidersPlugin/Agent2Providers/blob/6512ff9fead8dd0af552c7908e68b3a6f9d2aae2/wasm/qwenwork-intl/src/login_methods.rs#L35) | Device authorization; not every OAuth method is a redirect flow. |
| raccoon | 0.1.10 | [0 oauth / 1 API / 2 API / 3 desktop](https://github.com/ProvidersPlugin/Agent2Providers/blob/3a23d017c87eece3d24cd426209677f0b2c53507/wasm/raccoon/src/login.rs#L247) | — |
| tabbit | 0.1.2 | Not verified at this source tag | — |
| tabbit-intl | 0.1.2 | Not verified at this source tag | — |
| trae | 0.1.9 | [0 oauth / 1 API / 2 API](https://github.com/ProvidersPlugin/Agent2Providers/blob/d480c6a0ac88f7bbe4c35aeb6fc743453f59ef40/wasm/trae/src/i18n.rs#L32) | Browser choice + variant selector. |
| trae-intl | 0.1.3 | [0 oauth / 1 API / 2 API](https://github.com/ProvidersPlugin/Agent2Providers/blob/019ade59bccafc9d07f8a24658f88834cd95a1a3/wasm/trae-intl/src/i18n.rs#L100) | External browser; variant and region selectors. |
| workbuddy | 0.1.8 | [0 oauth / 1 API / 2 desktop](https://github.com/ProvidersPlugin/Agent2Providers/blob/e2792d01e4da30d711fca85241115b625bf579df/wasm/workbuddy/src/login.rs#L57) | — |
| workbuddy-intl | 0.1.8 | [0 oauth / 1 API / 2 desktop](https://github.com/ProvidersPlugin/Agent2Providers/blob/8ca4cdf07c61c59181564bad05874a4da2d0efeb/wasm/workbuddy-intl/src/login.rs#L58) | — |
| zcode | 0.1.8 | [0 oauth / 1 API / 2 API](https://github.com/ProvidersPlugin/Agent2Providers/blob/31083495405d2f658f430e9b54f06db7c4eca281/wasm/zcode/src/login.rs#L459) | Browser choice; plan selector. |
| zcode-intl | 0.1.8 | [0 oauth / 1 API / 2 API](https://github.com/ProvidersPlugin/Agent2Providers/blob/f8b8ccae0cc09f6d497124eff89e682d7f7c4a43/wasm/zcode-intl/src/login.rs#L338) | Browser choice; plan selector. |

## Acceptance boundaries

- Preserve declaration order, stable sparse indexes, label/locale, conditional prompt visibility, declared browser/callback mode and plugin-provided unavailability reasons. Never submit hidden defaults or secret placeholders.
- Full parity is not established for any row solely by reading source. Verify remaining exact releases via authenticated installation evidence and isolated, network-denied metadata discovery, with no login or real account. Do not substitute another tag, a vendor’s brand, or the AIGX synthetic sample.
- For unsupported local-only/embedded/SMS challenge methods, fail closed per method with a reason; continue offering unrelated supported methods. Do not automate challenges or assume the server’s desktop is the user’s device.
