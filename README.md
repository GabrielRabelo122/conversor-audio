# Comunicação Conviva

Ferramentas da comunicação da Igreja Presbiteriana Conviva. Duas abas:

- **Converter áudio ou vídeo**: solte o arquivo (ou cole o link do Google Drive) e escolha o formato no pop-up.
- **Cortar vídeo**: solte o vídeo e, se tiver, o áudio da mesa de som. O sistema encaixa o som e gera cortes para Instagram (em pé) ou YouTube (deitado), com logo e legenda.

O processamento é feito no navegador, com FFmpeg em WebAssembly. O servidor (Node, sem dependências npm) entrega o site,
baixa links do Drive e converte com FFmpeg nativo quando o navegador não consegue (e na saída em Opus).
`?motor=servidor` força a conversão de áudio no servidor.

## Recursos

- Áudio: MP3, WAV, M4A, FLAC, OGG, AAC e Opus; limite de tamanho (ex.: 800 MB → 45 MB), taxa exata, tags e capa
- MP3 a partir de WAV ou FLAC é feito em vários núcleos ao mesmo tempo (`public/mp3-parts.js`)
- Vídeo: MP4, MOV, WebM, MKV ou só o som; troca de formato sem recodificar quando dá
- Link do Drive: o navegador já recebe o arquivo enquanto o servidor ainda baixa
- Cortes: quantidade e duração escolhidas, começo e fim em pausas da fala, enquadramento ajustável
- Legenda: com, sem ou as duas versões; cinco letras (Montserrat é o padrão), contorno, sombra, palavra em destaque; dá para corrigir o texto e refazer
- No Instagram, logo e legenda ficam fora das faixas cobertas pelo aplicativo

## Mudar a cor ou o logo

As cores estão no começo de `public/styles.css`. O logo está em `public/brand/` (`logo.webp`, `hand.webp`, `icon.png` e
`logo-video.png`, o que vai nos vídeos). Posições e tamanho da legenda e do logo: `public/video/captions.js`.

## Requisitos

- Node.js 18.17 ou superior (sem dependências npm)
- FFmpeg e ffprobe com os codificadores `libmp3lame`, `libvorbis`, `libopus`, `aac` e `flac`
  (o build padrão da maioria das distribuições já inclui todos)

## Uso

```bash
npm start
```

Abra http://127.0.0.1:4173 no navegador.

Variáveis de ambiente (opcionais):

| Variável | Padrão | Função |
| --- | --- | --- |
| `PORT` | `4173` | Porta HTTP |
| `HOST` | `127.0.0.1` | Interface. Mantenha o padrão: o servidor não tem autenticação |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `ffmpeg` / `ffprobe` | Caminho dos binários |
| `MAX_CONCURRENCY` | metade dos núcleos (máx. 3) | Conversões simultâneas |
| `MAX_UPLOAD_BYTES` | 4 GB | Limite por arquivo |
| `FILE_TTL_HOURS` | 6 | Tempo até remover arquivos inativos |

## Como a meta de tamanho funciona

1. Calcula o orçamento de bits: `(meta − capa − cabeçalhos) ÷ duração`.
2. Ajusta pelo overhead do contêiner de cada codec e por uma margem de 1%.
3. Limita a taxa ao máximo do codec e à taxa da origem (aumentar a taxa acima da original não melhora o som).
4. Em taxas muito baixas, converte para mono, que soa melhor do que estéreo na mesma taxa.
5. Quando a meta é menor que a taxa mínima do codec, o aplicativo avisa e sugere Opus.

FLAC e WAV são sem perda: não controlam tamanho. O aplicativo estima o tamanho e avisa quando a meta não pode ser atingida.

MB é decimal (1 MB = 1 000 000 bytes), o mesmo critério de taxas de bits.

## Links do Google Drive

O arquivo precisa estar como "Qualquer pessoa com o link". Links de pasta e de documentos do Google não funcionam.
O servidor só acessa endereços do Google, montados a partir do id do arquivo, e apaga a cópia em seguida.

## Testes

```bash
npm test          # regras, API e legendas (usa o FFmpeg do sistema)
npm run test:ui   # telas, no navegador (requer Playwright)
```

## Estrutura

```
server.js, lib/        servidor HTTP, Drive, fila e FFmpeg nativo
shared/                regras de bitrate e argumentos do FFmpeg (servidor e navegador)
public/app.js          aba Converter        public/ui.js      pop-up e peças comuns
public/local-audio.js  conversão no navegador
public/video/cut-app.js  aba Cortar         captions.js       legenda (formato ASS)
public/video/planner-cuts.js  escolha dos trechos    sync-core.js  encaixe do áudio da mesa
public/video/transcribe-*.js  reconhecimento de fala (Whisper, no navegador)
```

## Privacidade

- Arquivos ficam em uma pasta temporária privada (`0700`) criada no início e apagada ao encerrar.
- O servidor escuta apenas em `127.0.0.1`, e requisições de outras origens são rejeitadas.
- Tags e capa são removidas quando a opção de metadados está desligada.

## Reconhecimento de fala

A legenda usa o Whisper (`whisper-small`, gratuito, sem chave) dentro do navegador. Na primeira vez ele baixa cerca de
250 MB, que ficam guardados. Só os cortes escolhidos são transcritos. O reconhecimento pode errar palavras: confira e use
"Corrigir legenda". As letras das legendas têm licença livre (OFL, em `public/vendor/fonts/`); o motor de vídeo é GPL (`public/vendor/NOTICE.md`).
