# Avisos de software de terceiros

Esta pasta contém o FFmpeg compilado para WebAssembly, usado para processar vídeos **dentro do navegador**.

- `ffmpeg/` — `@ffmpeg/ffmpeg` 0.12.15 (MIT), interface JavaScript.
- `ffmpeg-core-mt/` — `@ffmpeg/core-mt` 0.12.10 (build com várias threads), build do FFmpeg com x264, libvpx, LAME, Opus e outras bibliotecas.
  Licença **GPL-2.0-ou-posterior** (por incluir o x264). Código-fonte e instruções de compilação:
  https://github.com/ffmpegwasm/ffmpeg.wasm e https://github.com/ffmpegwasm/ffmpeg.wasm-core
- FFmpeg: https://ffmpeg.org/ (LGPL/GPL conforme os componentes habilitados).

Os arquivos são distribuídos sem modificação.

## Codecs do computador

- `mediabunny/` — Mediabunny 1.66.8 (MPL-2.0), lê e grava MP4, MOV, WebM, MP3 e outros com o WebCodecs. Sem modificação.
  https://github.com/Vanilagy/mediabunny

## Transcrição (Whisper no navegador)

Esta pasta também contém `transformers/`, usado para transcrever a fala:

- `transformers.bundle.js` — `@huggingface/transformers` 3.x (Apache-2.0), empacotado com esbuild.
- `ort-wasm-simd-threaded.jsep.mjs` e `ort-wasm-simd-threaded.jsep.wasm` — ONNX Runtime Web (MIT).

O modelo de fala (`onnx-community/whisper-small`, Whisper da OpenAI, licença MIT) não é guardado no repositório:
o navegador o baixa do Hugging Face na primeira vez e o mantém em cache.

## Fonte

- `fonts/geist.woff2` — Geist, da Vercel (SIL Open Font License 1.1). https://github.com/vercel/geist-font
