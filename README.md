# Koetori（声取り）

PC の中だけで動く、音声文字起こし・ライブ字幕アプリ。音声をクラウドに送らない。

Offline speech-to-text and live captions for the desktop. Speech recognition and translation run entirely on your PC; no audio leaves the machine.

- 音声認識: [Cohere Transcribe 2](https://huggingface.co/CohereLabs/cohere-transcribe-2.0)（GGUF, Apache-2.0）を [transcribe.cpp](https://github.com/handy-computer/transcribe.cpp) で実行
- 同時翻訳: [Tencent Hy-MT3 1.8B](https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF)（Apache-2.0）を [node-llama-cpp](https://github.com/withcatai/node-llama-cpp) で実行
- UI: Electron + TypeScript

## ダウンロード

[Releases](https://github.com/nichori-115/koetori/releases) から Windows 版を取得する。

- `Koetori Setup x.y.z.exe`: インストーラ（管理者権限は不要、インストール先を選べる）
- `Koetori x.y.z.exe`: ポータブル版（インストール不要）

コード署名をしていないので、初回は SmartScreen の警告が出る（「詳細情報」→「実行」）。

## 機能

- **ライブ字幕**: 起動するとすぐ、選んだ音声を字幕にし続ける。話している途中の言葉も仮の字幕として出し、区切りで確定させる
- **音声ソース**: 上部バーで **PC音声**（システム出力：Teams・Zoom・YouTube など PC で再生中の音）・**マイク**（自分の声）・**両方**（マイク + PC音声をミックス）を切り替える。**PC音声** は仮想オーディオケーブルやステレオミキサーを使わず、Windows の WASAPI ループバックで出力音声を直接取り込む（マイク経由ではない）
- **同時翻訳**: 字幕の下に訳文を出す。English / 日本語 / 简体中文 / 繁體中文 / 한국어
- **録音**: 録音中だけ音声と字幕を履歴に保存する。ライブ字幕とは独立
- **音声ファイルの文字起こし**: wav / mp3 / m4a / mp4 / ogg / flac / webm など（ドラッグ&ドロップ可）
- 再生位置と本文の同期、本文の手修正、全文検索
- 書き出し: txt / 時刻・訳文付き txt / Markdown / SRT / 元音声
- 最前面ピン、グローバルショートカット `Ctrl+Alt+R` で録音開始/停止
- 録音は逐次ディスクに書くので、アプリが落ちても残る

## 初回起動

モデルは exe に同梱せず、初回に Hugging Face から自動でダウンロードする。

| モデル | サイズ | いつ |
|---|---|---|
| Cohere Transcribe 2 Q5_K_M | 約 1.7 GB | 初回起動時（既定） |
| Cohere Transcribe 2 Nano Q5_K_M | 約 390 MB | 設定で「軽量 nano」を選んだとき |
| Hy-MT3 1.8B Q4_K_M | 約 1.1 GB | 翻訳を初めて有効にしたとき |

- 中断しても続きから再開する
- 旧モデル（Cohere Transcribe 03-2026）を使っていた場合は、起動時に新しいモデルを裏で取得し、取得が終わると自動で切り替えて旧モデルのファイルを削除する。取得中も旧モデルで字幕・録音を続けられる。設定で手動選択したモデルと、exe の隣の `models` フォルダに置いたモデルは削除しない
- 設定の「音声認識モデル」で標準と軽量 nano を切り替えられる。nano は約4倍速くダウンロードも約4分の1だが、日本語の誤り率は標準より高い（FLEURS の CER で標準 3.14%、nano 4.57%、旧モデル 5.13%）。スペックの低い PC や、長い録音の後処理を早く終えたいとき向け。切り替えると選んだ方を裏で取得し、終わると自動で入れ替えて使わない方のファイルを削除する（削除の対象は上と同じく、アプリが自分でダウンロードしたものだけ）
- OS のプロキシ設定（PAC 含む）に従う
- ダウンロード中も録音はできる。文字起こしはモデルの準備ができてから行う

## 動作環境

- Windows 10/11 x64
- Microsoft Visual C++ 2015–2022 再頒布可能パッケージ (x64) 14.40 以上（古いと推論エンジンが起動時に落ちる）
- メモリ 8 GB 以上推奨
- GPU は不要。Vulkan 対応 GPU があれば自動で使う

macOS（Apple Silicon）でも開発用に動くが、配布はしていない。**PC音声**／**両方** を使うには macOS 13 以降と「画面とシステムオーディオの収録」の許可が要る。

## PC音声（システム出力）の使い方と制約（Windows）

1. アプリ上部左のセレクタで **PC音声**（PC の出力のみ）または **両方**（マイク + PC音声）を選ぶ
2. 会議アプリ・動画プレイヤーなどを再生すると、仮想ドライバ（VB-Cable など）やステレオミキサーなしでそのままライブ字幕・録音ができる
3. 右上 `…` → **設定…** → **音声入力・テスト** から、**PC音声**・**マイク**・**両方** の入力レベル確認とテスト録音の再生確認ができる

制約・注意点:
- **対象は Windows の既定の再生デバイス**: 別の出力デバイス（例: ヘッドセットや別スピーカー）へ出力している場合は、Windows の「サウンド」設定でそのデバイスを既定にするか、デバイス切り替え後に再試行する
- **排他モードのアプリは対象外**: WASAPI 排他モードや ASIO を使う一部アプリの音は Windows ミキサーを通らないため取り込めない
- **「両方」を使うときはヘッドホン推奨**: スピーカーから出た音がマイクに回り込むと二重に認識されやすくなる
- **エラー時**: 再生デバイスが無効・未接続の場合や権限エラー時は、状態バーと画面上のバナーに理由と「再試行」ボタンが表示される

## 組織内で配る場合

`resources/koetori.config.example.json` を `koetori.config.json` にリネームし、`Koetori.exe` と同じフォルダ（またはその `resources\`）に置くと、全員の既定値を決められる。各ユーザーが設定画面で変えた値が優先される。

```json
{
  "modelPath": "",
  "asrModel": "standard",
  "modelDownloadUrl": "http://intranet.example/koetori/cohere-transcribe-2.0-Q5_K_M.gguf",
  "nanoModelDownloadUrl": "http://intranet.example/koetori/cohere-transcribe-2.0-nano-Q5_K_M.gguf",
  "translateModelDownloadUrl": "http://intranet.example/koetori/Hy-MT3-1.8B-Q4_K_M.gguf",
  "language": "ja"
}
```

外部に出られない環境では、モデルを社内サーバーに置いて `modelDownloadUrl` / `nanoModelDownloadUrl` / `translateModelDownloadUrl` を向けるか、GGUF を `%APPDATA%\Koetori\models\` に置く。

## プライバシー

- 音声・文字起こし結果・設定は `%APPDATA%\Koetori\` にだけ保存する
- 外部への通信はモデルのダウンロードだけ

## 制約

Cohere Transcribe 2 の仕様による:

- 言語は事前に 1 つ選ぶ（モデルには自動判定もあるが、アプリでは使っていない）。対応: ja, en, zh, ko, fr, de, es, it, pt, nl, pl, el, vi, ar
- 話者分離なし
- 単語単位のタイムスタンプは使っていない（モデルは対応しているが、無音区切りの区間ごとに時刻を付けている）

## 開発

```bash
npm install
npm start
```

Windows 版のビルド（Windows 上、または Mac からクロスビルド。Mac では署名用に wine が要る）:

```bash
npm run dist:win
```

`release/` にインストーラとポータブル版ができる。Mac からのクロスビルドでは、`scripts/fetch-win-natives.mjs` が Windows 用のネイティブモジュールを取ってくる。

## ライセンス

アプリ本体: MIT

使用しているもの: transcribe.cpp (MIT) / llama.cpp・node-llama-cpp (MIT) / ggml (MIT) / Cohere Transcribe 2 (Apache-2.0) / Tencent Hy-MT3 1.8B (Apache-2.0)。Cohere の元モデルは Hugging Face 上で利用規約への同意が必要な gated リポジトリなので、組織で使う場合は規約を確認すること。
