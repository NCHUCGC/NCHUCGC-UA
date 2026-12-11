# 興大卡研 NCHUCGC｜Union Arena 線上模擬器

本 Repository 為 **GitHub Pages 正式部署版**（僅保留網站實際運作所需的 27 個檔案，乾淨無開發雜檔）。

## 入口頁面

- **主大廳／排表／組牌器／連線對戰**：`index.html`
- **✨ 新版 V4 直向自動對戰室（手機單手友善＋全卡池純狀態引擎）**：`battle-v4.html`

---

## 檔案結構一覽（共 27 個網站運作檔）

### 1. 主入口與樣式（5 檔）
| 檔案 | 說明 |
|---|---|
| `index.html` | 網站首頁、環境排表、牌組構築、對戰大廳與舊版對戰桌 |
| `manifest.json` | PWA 行動裝置設定檔 |
| `styles.css` | 主站版面樣式 |
| `theme-playmat.css` | 對戰桌牌墊主題樣式 |
| `mobile-responsive.css` | 舊站手機版響應式樣式 |

### 2. V4 新版直向自動對戰室（5 檔）
| 檔案 | 說明 |
|---|---|
| `battle-v4.html` | V4 對戰室頁面（手機原生直向 100dvh / 桌機雙欄檢視） |
| `battle-v4.css` | V4 對戰室樣式（零縮放、大觸控按鈕、發光合法格提示） |
| `battle-v4.js` | V4 互動控制器（兩段點擊操作、全部選擇彈窗與裁判輔助） |
| `ua-engine-v4.js` | 純狀態規則核心引擎 + Beam Search AI + 全卡池自動/輔助整合 |
| `ua-tier-decks-18.js` | 18 副環境排表牌組內建資料包 |

### 3. 全卡池與共用資料（6 檔）
| 檔案 | 說明 |
|---|---|
| `cards.js` | 全系列日文官方卡池資料（含最新賽馬娘 UA59 等系列） |
| `cards-zh.js` | 官方繁體中文卡名與效果翻譯對照表 |
| `tier-data.js` | 社團環境排表資料 |
| `img-config.js` | 卡圖來源與離線 SVG 降級設定 |
| `ua-utils.js` | 共用工具函式 |
| `ua-v3-catalog.js` | v3 編譯器產出的確定性卡片效果 IR 包 |

### 4. 連線大廳與後台模組（4 檔）
| 檔案 | 說明 |
|---|---|
| `firebase-config.js` | Firebase 專案設定 |
| `firebase-lobby.js` | 線上對戰房大廳與雲端牌組同步 |
| `app-portal.js` | 首頁儀表板、公告與環境排表邏輯 |
| `admin-test-mode.js` | 管理員測試模式 |

### 5. 舊版對戰桌與 AI（7 檔）
| 檔案 | 說明 |
|---|---|
| `app-battle.js` | 牌組構築、代牌列印、舊版對戰桌操作與 PeerJS 連線 |
| `ua-rule-engine.js` | 舊版規則引擎 |
| `ua-v3-bridge.js` | 舊版對戰桌接軌 v3 IR 的橋接層 |
| `腳本.js` | 舊版手寫卡片腳本 |
| `ua-ai-state.js` | 舊版 AI 盤面狀態讀取 |
| `ua-ai-brain.js` | 舊版 AI 決策核心 |
| `ua-ai-opponent.js` | 舊版 AI 對手控制器 |
