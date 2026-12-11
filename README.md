# 興大卡研 NCHUCGC｜Union Arena 線上模擬器

本 Repository 為 **GitHub Pages 正式部署版**（僅保留網站實際運作所需的 22 個檔案，無開發雜檔）。

## 檔案結構一覽

### 1. 主入口與桌墊主題樣式（5 檔）
| 檔案 | 說明 |
|---|---|
| `index.html` | 網站首頁、環境排表、牌組構築、對戰大廳與對戰桌 |
| `manifest.json` | PWA 行動裝置設定檔 |
| `styles.css` | 主站版面樣式 |
| `theme-playmat.css` | 真實深綠桌墊與暖炭灰紙感主題樣式 |
| `mobile-responsive.css` | 手機版響應式與觸控優化樣式 |

### 2. 全卡池與共用資料（6 檔）
| 檔案 | 說明 |
|---|---|
| `cards.js` | 全系列官方卡池資料（含最新賽馬娘 UA59 等系列） |
| `cards-zh.js` | 官方繁體中文卡名與效果翻譯對照表 |
| `tier-data.js` | 社團環境排表資料 |
| `img-config.js` | 卡圖備援圖床與離線 SVG 降級設定 |
| `ua-utils.js` | 共用工具函式 |
| `ua-v3-catalog.js` | v3 編譯器產出的確定性卡片效果 IR 包 |

### 3. 連線大廳與後台模組（4 檔）
| 檔案 | 說明 |
|---|---|
| `firebase-config.js` | Firebase 專案設定 |
| `firebase-lobby.js` | 線上對戰房大廳與雲端牌組同步 |
| `app-portal.js` | 首頁儀表板、公告與環境排表邏輯 |
| `admin-test-mode.js` | 管理員測試模式 |

### 4. 對戰桌操作、規則引擎與 AI（7 檔）
| 檔案 | 說明 |
|---|---|
| `app-battle.js` | 牌組構築、代牌列印、對戰桌操作與 PeerJS 連線 |
| `ua-rule-engine.js` | 自動規則與效果語義解讀引擎 |
| `ua-v3-bridge.js` | v3 編譯器確定性 IR 前端橋接層 |
| `腳本.js` | 手寫卡片效果腳本 |
| `ua-ai-state.js` | AI 盤面狀態讀取 |
| `ua-ai-brain.js` | AI 決策核心 |
| `ua-ai-opponent.js` | AI 對手控制器 |
