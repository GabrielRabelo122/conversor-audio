# Conversor de Áudio

Conversor e compressor de áudio que roda 100% no seu computador. Usa o **FFmpeg nativo**
para processar, transmite arquivos em disco (memória constante, mesmo com 800 MB+) e não envia
nada para a internet. Ele só acessa a internet para baixar um link do Google Drive que você colar.

## Recursos

- Formatos de entrada e saída: MP3, WAV, AAC, FLAC, OGG, OPUS e M4A
- Meta de tamanho (ex.: 800 MB → 45 MB): a taxa de bits é calculada pela duração, codec e meta
- Presets: Máxima qualidade, Equilibrado, Alta compressão e Personalizado
- Metadados extraídos: duração, taxa, codec, amostragem, canais e tamanho
- Arrastar e soltar, conversão em lote, progresso em tempo real, cancelamento
- Player com forma de onda: ouça, navegue e compare original × convertido na mesma posição
- Link do Google Drive: o servidor baixa o arquivo direto e já converte (retoma se a conexão cair)
- No site hospedado, o áudio é convertido no navegador de quem usa; o servidor fica de reserva (e faz o Opus). Em `127.0.0.1` usa o FFmpeg nativo. `?motor=navegador` ou `?motor=servidor` força a escolha
- Downloads individuais; os originais nunca são alterados
- Opção de manter ou remover tags e capa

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

Cole o link do arquivo e clique em **Baixar e converter** (vários links: separe com espaço).
O arquivo precisa estar como "Qualquer pessoa com o link". Links de pasta e de documentos do Google não funcionam.
Na aba Vídeo funciona igual: o servidor baixa, entrega ao navegador (onde o vídeo é processado) e apaga a cópia.
O servidor só acessa endereços do Google, montados a partir do id do arquivo.

## Testes

```bash
npm test
```

Os testes cobrem as regras de bitrate (`test/planner.test.js`) e a API de ponta a ponta com
FFmpeg real em todos os formatos, verificando cada saída com ffprobe (`test/api.test.js`).

## Estrutura

```
server.js            servidor HTTP (stdlib), uploads por streaming, Range para o player
lib/ffmpeg.js        probe de metadados, montagem de argumentos e progresso do FFmpeg
lib/drive.js         leitura de links e download do Google Drive
lib/store.js         arquivos temporários, fila de conversões, limpeza
shared/media.js      leitura de metadados e argumentos do FFmpeg (servidor e navegador)
public/local-audio.js  conversão de áudio no navegador
shared/planner.js    regras de codec e planejamento de bitrate (servidor e navegador)
public/              interface (HTML, CSS e JS sem build); wave.js desenha as formas de onda
test/                testes unitários e de integração
```

## Privacidade

- Arquivos ficam em uma pasta temporária privada (`0700`) criada no início e apagada ao encerrar.
- O servidor escuta apenas em `127.0.0.1`, e requisições de outras origens são rejeitadas.
- Tags e capa são removidas quando a opção de metadados está desligada.


## Ferramentas de vídeo (`/video.html`)

Tudo roda no navegador, com FFmpeg em WebAssembly (nada é enviado ao servidor):

- **Sincronizar áudio bom**: informe o vídeo e uma gravação longa (ex.: áudio da mesa). O sistema acha onde o vídeo está dentro do áudio (correlação de envelopes + refinamento GCC-PHAT, correção de deriva de relógio) e troca o som da câmera. Mostra a confiança e uma prévia para você confirmar.
- **Cortar em takes** de 40 s a 1 min 30 (configurável), preferindo pausas da fala e quadros-chave (corte sem recodificar).
- **Converter formato**: MP4, WebM, MOV, MKV.

Código em `public/video/` (`sync-core.js`, `planner-cuts.js`, `pipeline.js`, `engine.js`). O motor fica em `public/vendor/` (licença GPL, ver `NOTICE.md`). Testes: `npm test`.

### Transcrição e títulos dos takes

Na aba Vídeo, a fala é transcrita no próprio navegador com o Whisper (modelo `whisper-small`, gratuito, sem chave de API). Com isso, os cortes caem no fim das frases e buscam um gancho no começo; cada take recebe um título (a frase de gancho, ou palavras-chave) e um trecho da fala. Na primeira vez o modelo (cerca de 250 MB) é baixado e fica em cache. Transcrever leva cerca de metade da duração do áudio no navegador. Os títulos e ganchos saem de regras sobre palavras, não de IA generativa.
