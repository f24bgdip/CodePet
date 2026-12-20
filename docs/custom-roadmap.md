# CodePet カスタマイズ・Fork 運用 基本計画

このドキュメントは、CodePet を自分の Fork で継続的に運用・カスタマイズしていくための基本計画と作業チェックリストです。

---

## 1. リポジトリ・ブランチ構成

- **`upstream`**: `https://github.com/nokryong/CodePet.git`（本家・更新の取り込み専用）
- **`origin`**: `https://github.com/f24bgdip/CodePet.git`（自分の Fork・バックアップ用）
- **`main` ブランチ**: `upstream/main` と完全に同じ状態を保つ基準ブランチ（直接編集しない）
- **`custom` ブランチ**: 自分の実質的な本線（安定版・動作確認済みコミットを積み上げる）
- **トピックブランチ（作業中）**: 大きな機能は `feat/...` ブランチで作業し、確認後に `custom` へマージして削除する

---

## 2. `custom` ブランチに反映済みの内容（`origin/custom` へプッシュ済み）

1. `b3c51fc` — 右パネル `Files` のファイルツリー表示修正・ソート修正・高さリサイザー
2. `38b0ae5` — アシスタント回答へのコピーボタン追加
3. `3fd807b` — チャット内検索バー（`Ctrl+F`）と多言語翻訳（※ スレッド検索は `Ctrl+K` のまま維持）
4. `79eb464` — Codex Windows サンドボックスのアクセス拒否時フォールバックとエラー案内改善
5. `ded19e2` — Antigravity (`agy`) セッションの画像添付対応（初回・追加入力 `steer` 両方）
6. `b5fcc04` — ファイルリサイザー・Codex サンドボックス案内文言の翻訳補完

---

## 3. 今後の作業計画（少しずつ進める用）

### フェーズ 1：`feat/copilot`（GitHub Copilot プロバイダ対応）の完了
現在、`feat/copilot` ブランチで関連ユニットテスト 77 件パス済み・コミット済み。あとは実機確認と `custom` へのマージが残っています。

- [x] **コミット 1（実装・テスト・翻訳）** — `1e9e54a`
  - `src/providers/provider-capabilities.js`, `test/provider-capabilities.test.js`
  - `src/chat/chat-argv.js`, `test/chat-argv.test.js`
  - `src/chat/chat-agent-runner.js`, `src/chat/chat-ipc.js`
  - `src/chat-artwork.js`, `test/chat-emoticons.test.js`, `test/remote-bridge.test.js`
  - `src/ui-messages.js`
- [x] **コミット 2（ドキュメント・パッケージ情報）** — `package.json`, `README*.md`
- [ ] **実機での動作確認**（Copilot CLI 連携、権限モード、表示・絵文字フォールバック等）
- [ ] **`custom` へ統合 & 後片付け**
  - `git switch custom` → `git merge feat/copilot` → `git push origin custom`
  - 確認後、`feat/copilot` ブランチと退避済みスタッシュ（`wip: github-copilot-provider`）を整理

---

### フェーズ 2：保留中機能の検討（スタッシュ管理）
現在はスタッシュに退避してあるため、時間が取れるときに順番に判断・再開します。

- [ ] **スキル管理機能（ZIP インポート & 設定画面一覧）**
  - 退避先: `stash@{1}`（`wip: skill-management-zip-import`）
  - 方針: 途中の状態のため、仕様・UI・安全性をしっかり設計してから `feat/skills` 等の別ブランチで再開する。
- [ ] **メンションなしメッセージの送信先設定（`unmentionedMessageTarget`）**
  - 退避先: `stash@{2}`（`wip: unmentioned-message-target`）
  - 方針: 本家は「全員へは `@all` を使う」設計のため、しばらく `@all` 運用を試して不要なら破棄、必要になったら復元する。

---

## 4. 本家（`upstream/main`）の更新を取り込む手順

本家に新機能や修正が入ったときは、以下の手順で取り込みます：

```powershell
# 1. 本家の最新をローカルの main に取り込む
git switch main
git pull upstream main

# 2. 自分の custom ブランチに戻って本家の変更をマージする
git switch custom
git merge main

# 3. 動作確認後、自分の Fork にバックアップする
git push origin custom
```
