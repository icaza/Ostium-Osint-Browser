<div align="center">

![Ostium OSINT Browser](https://img.shields.io/badge/OSINT-Browser-blue?style=for-the-badge)
![Version](https://img.shields.io/badge/version-release-orange?style=for-the-badge)
![License](https://img.shields.io/badge/license-mit-green?style=for-the-badge)
![Platform](https://img.shields.io/badge/platform-Windows-lightgrey?style=for-the-badge)

**An OSINT-oriented web browser with powerful built-in tools for investigation and open-source intelligence research**

![Ostium Logo](https://veydunet.com/ostium/pic/svg-ostium2.png)

[📥 Download](https://github.com/icaza/Ostium-Osint-Browser/releases/) • [📖 Documentation](https://github.com/icaza/Ostium-Osint-Browser/wiki) • [🎥 Tutorials](https://youtube.com/playlist?list=PL2P_w0qK8vNugPLFuQ2ap_3Kvi00wrNBy&si=a3VF6P6szfZok3sn) • [💬 Discord](https://discord.com/channels/1213972832657350677/)

</div>

## 🎯 About

Ostium OSINT Browser is a specialized web browser designed for digital investigation professionals, cybersecurity experts, and open-source intelligence (OSINT) analysts. Built on the open-source Chromium project and powered by Microsoft Edge WebView2, it provides a secure, feature-rich platform for your research.

### 🌟 Key Features

- **🔒 Complete Privacy**: No data collection, everything stays local
- **🛠️ Built-in Tools**: Over 50 OSINT-dedicated features
- **🚀 Portable**: No installation required, just extract and run
- **🔄 Always Up-to-Date**: Automatic updates via Edge WebView2
- **🎓 Accessible**: Designed for both professionals and beginners

## 💼 Target Users

Ostium OSINT Browser is designed for professionals who analyze public information on the Internet while preserving their anonymity and security:

- **🕵️ OSINT Analysts**: Open-source intelligence collection and analysis
- **🔐 Cybersecurity Experts**: Vulnerability identification and Dark Web monitoring
- **👮 Law Enforcement**: Digital investigations and inquiries
- **📰 Journalists**: Fact-checking and in-depth investigations
- **🏢 Businesses**: Strategic intelligence and reputation protection
- **🎓 Researchers**: Academic studies and data analysis

## 📛 Ostium Multi-Session Environment

**Ostium Multi-Session Environment** completely isolates your browsing activities by creating a **separate environment** for each session.

### How does it work?

**Complete isolation between sessions**

Each environment works like an independent browser. Browsing data is not shared between environments, including:

- Cookies
- Session data
- Cache
- Other locally stored browsing data

This ensures that one session cannot reuse data from another session.

### A unique environment for every startup

Every time you start **Ostium OSINT Browser**, a new environment is automatically created with a **random, unique name**.

Environments are stored in the following directory:

`EnvironmentWebview`

You can completely delete the contents of this directory whenever you want to clean up data from previous sessions.

Note: It is not necessary to manually delete previous environments to ensure session isolation. A new and unique environment is created each time Ostium OSINT Browser is launched.

### Multiple simultaneous sessions

You can also run multiple sessions at the same time. Each session uses its own environment and remains **completely independent from the others**.

For example, this allows you to use multiple accounts from the same service without sharing cookies or session data between them.

**In summary:**  
**1 startup = 1 new environment = 1 isolated session.**

With the [RestartSession](https://github.com/icaza/Ostium-Osint-Browser/tree/master/RestartSession) tool (accessible via the Tools menu or directly at the root of Ostium), you can resume an existing session or assign it a custom name. This is useful when conducting an investigation and needing to preserve your search history.

**⚠️ Important!** each session is independent. If you modify advanced browser settings, those changes apply only to the current session; they do not carry over to other sessions. Therefore, to ensure a change takes effect, make it within the relevant session.

## 🔒 Encrypted Virtual Disk (VeraCrypt)

**Enhanced Protection:** Seamless integration of the open-source tool **VeraCrypt** to isolate and encrypt the Ostium workspace. [Download link](https://veracrypt.io/en/Downloads.html) - [GitHub](https://github.com/veracrypt/VeraCrypt)

**Data Privacy:** The `EnvironmentWebview` working directory (cookies, history, and session data) is hosted within an encrypted container (`.hc`).

**Automated Launch:** Automatic volume mounting, Ostium startup, and secure unmounting upon closure, managed by the `Start_Secure_Container.bat` script.

**Flexibility:** Option to choose between a standard session (`Ostium.exe`) and a highly secure session on an encrypted disk at any time.

More information on usage [EN](Create_an_Encrypted_Virtual_Disk_with_VeraCrypt.md) [FR](Créer_un_disque_virtuel_chiffré_avec_VeraCrypt.md)

## ✨ Main Features

### 🤖 Artificial Intelligence
- **OOB Ai**: Integrated Ollama client for AI-assisted analysis
### AI-Enhanced Features: Integrated advanced AI technology for translation, summarization, recommendations, and more, making reading smarter


### 🧩 Navigation & Control
- Advanced cookie management
- User-Agent switching (Mobile, GoogleBot)
- JavaScript enable/disable
- Integrated DevTools
- Multi-window support

### 🔗 Web Content Extraction
- URL unshortener
- Link, word, and image extraction
- Article and content extraction
- HTML to text conversion
- Duplicate-free word detection

### 🧠 Scripts & Automation
- JavaScript script injection
- Auto-injection of scripts
- Bookmarklet creation and usage
- Regular expressions (Regex)
- Custom tool extensions

### 📡 RSS & Monitoring
- RSS feed management by categories
- Feed reading with voice synthesis
- Automatic and manual tracking modes
- Page change monitoring

### 🗺️ Mapping & Geolocation
- Geolocation data extraction
- Map project creation
- Marker and point-of-interest addition
- Route creation and saving
- Support for 22 map providers

### 📊 Data Processing
- Semantic text analysis
- Bulk URL construction
- GET requests and HTML table creation
- Large JSON file processing
- JSON/XML to SVG diagram conversion
- Export to CSV, JSON, PDF

### 📁 File & System Tools
- PDF to TXT conversion
- Page saving to PDF
- Cookie export
- Directory backup
- Directory structure export
- AES-256 encryption
- File analysis with SecureFileExplorer
- SDelete integration in Windows context menu

### 🕵️ Privacy & OSINT Utilities
- Integrated Wayback Machine
- YouTube without ads
- Fake fingerprint spoofing
- Local CyberChef
- Customizable editor

## 🚀 Installation

### Prerequisites

- **Windows** (7, 8, 10, 11)
- **OpenJDK**: [Download](https://learn.microsoft.com/en-us/java/openjdk/download)
- **Edge WebView2**: [Download](https://developer.microsoft.com/en-us/microsoft-edge/webview2/consumer/?form=MA13LH)
- **Node.js 14+**: [Download](https://nodejs.org/)

### Quick Installation

1. Download the latest version from [Releases](https://github.com/icaza/Ostium-Osint-Browser/releases/)
2. Extract the archive
3. Launch `Ostium.exe`

**No complex installation required!**

## 📚 Documentation

Each tool has its own documentation page with video tutorial.

### 📖 Quick Access
- [🏠 Wiki Homepage](https://github.com/icaza/Ostium-Osint-Browser/wiki)
- [🛠️ Complete Tools List](https://github.com/icaza/Ostium-Osint-Browser/wiki/Tools)
- [🎥 YouTube Playlist](https://youtube.com/playlist?list=PL2P_w0qK8vNugPLFuQ2ap_3Kvi00wrNBy&si=a3VF6P6szfZok3sn)

## 🔒 Privacy and Security

Your privacy is our top priority:

- ✅ **No data collection**
- ✅ **No tracking**
- ✅ **100% local storage**
- ✅ **No cloud connection**
- ✅ **Complete history deletion possible**
- ✅ **Total control over your data**

Upon closing, you can choose to completely erase your history while preserving essential investigation data.

## 🛠️ Technologies Used

Ostium OSINT Browser relies on proven open-source technologies:

- **[Chromium](https://www.chromium.org/)**: Open-source rendering engine
- **[Microsoft Edge WebView2](https://developer.microsoft.com/microsoft-edge/webview2/)**: Modern and secure runtime
- **[PlantUML](https://plantuml.com/)**: Diagram generation (LGPL)
- **[HtmlAgilityPack](https://html-agility-pack.net/)**: HTML parsing
- **[SQLite](https://www.sqlite.org/)**: Embedded database

[View all dependencies](https://github.com/icaza/Ostium-Osint-Browser/network/dependencies)

# 🛠️ Toolset

## 🟢 OSTIUM OSINT Watcher

### Evidence-grade change detection for web pages, built for OSINT investigators.

Register a list of pages, run a check whenever you need one (or let the app check on a randomized interval), and get a verdict — modified, unchanged, or unreachable — backed by layered cryptographic fingerprints and a line-level diff, not a single fragile hash. Native Windows app, fully offline data storage. [More](https://github.com/icaza/OsintWatcher)

## 🟢 WARC Archiver

### WARC Archiver — Web archiving with evidentiary value.

A Windows desktop application that preserves a web page and everything it loads as a standards-based WARC 1.1 archive (ISO 28500), fingerprints it with SHA-256 and SHA-512, records the capture in a tamper-evident audit log, and can sign the evidence with an X.509 certificate. A built-in verifier re-checks everything independently. [More](https://github.com/icaza/WARC-Archiver)

## 🟢 OstiumIAtrad

### Local, AI-assisted text translation for Windows — nothing ever leaves your PC.

OstiumIAtrad is a lightweight Windows desktop app that translates text using a small AI language model running entirely on your own machine or local network — through Ollama, LM Studio, or any other OpenAI-compatible local server. No cloud API keys, no per-word pricing, no text ever sent over the internet. [More](https://github.com/icaza/OstiumIAtrad)

## 🟢 Web To Markdown

### Windows command-line web extraction utility.

Windows command-line web extraction utility. The process has no visible console or GUI. It accepts a URL, renders the page with WebView2, extracts the rendered DOM rather than the HTML source, and writes a Markdown report into reports_. [More](https://github.com/icaza/WebToMarkdown)

## 🟢 IAnon

IAnon is a Windows application that runs locally using Ollama, designed to rewrite text to mask distinctive linguistic patterns while preserving meaning and factual content. IAnon alters the writing style to make stylometric analysis more difficult, thereby protecting the author's identity. [More](https://github.com/icaza/IAnon)

## 🟢 EvidenceCollector

This tool is an open-source software solution designed to meet the technical requirements of the AFNOR NF Z67-147 standard. Fully functional and developed to ensure optimal technical reliability, this software serves as a collection aid. [More](https://github.com/icaza/EvidenceCollector)

## 🟢 NetLog Viewer

**NetLog Viewer** is a fast, resource-efficient Windows Forms application for visualizing, analyzing, and inspecting Chromium and Microsoft Edge NetLog files (`chrome://net-export` and `edge://net-export`). [More](https://github.com/icaza/NetLogViewer)

## 🟢 WikiMonitor

Real-time monitoring of Wikipedia and Wikimedia changes for Windows. [Source stream:](https://stream.wikimedia.org/v2/stream/recentchange) Every request sends User-Agent: WikiMonitor/1.0 (https://veydunet.com; contact@veydunet.com) (defined in Core/AppInfo.cs). [More](https://github.com/icaza/WikiMonitor)

### Report a Bug or Suggest a Feature

- [Open an issue](https://github.com/icaza/Ostium-Osint-Browser/issues)
- [Join Discord](https://discord.com/channels/1213972832657350677/)

## 📜 License

This project uses several open-source components under different licenses:

- **MapLibre GL JS**: BSD 3-Clause License
- **Map data and tiles**: © OpenStreetMap contributors (data under ODbL)
- **PlantUML**: LGPL
- **Chromium**: BSD License
- See [DEPENDENCIES](https://github.com/icaza/Ostium-Osint-Browser/network/dependencies) for more details

## 📞 Support & Contact

- 🌐 **Website**: [veydunet.com/product/ostium-osint-browser/](https://veydunet.com/product/ostium-osint-browser/)
- 📖 **Wiki**: [Complete Documentation](https://github.com/icaza/Ostium-Osint-Browser/wiki)
- 🎥 **YouTube**: [Video Tutorials](https://youtube.com/playlist?list=PL2P_w0qK8vNugPLFuQ2ap_3Kvi00wrNBy&si=a3VF6P6szfZok3sn)
- 💬 **Discord**: [Help and Suggestions](https://discord.com/channels/1213972832657350677/)
- 📧 **Contact**: [Via website](https://veydunet.com/contact/)

## 🎯 Roadmap

Ostium OSINT Browser is in active development. Many features are planned:

- [ ] Complete multilingual interface
- [ ] New analysis modules
- [ ] Third-party OSINT API integration
- [ ] Collaboration mode
- [ ] Enhanced report export
- [ ] More map providers

**Stay tuned for upcoming updates!**

## ⚠️ Disclaimer

**Legal notice** : Ostium OSINT Browser is intended for legal and ethical OSINT investigations only.
Users are responsible for complying with applicable laws.

## 🙏 Acknowledgments

A big thank you to all contributors and open-source projects that make Ostium OSINT Browser possible, especially:

- The Chromium team
- Microsoft for Edge WebView2
- The OSINT community
- GCHQ UK's intelligence, security and cyber agency
- VeraCrypt
- National Library Of Norway
- All our testers and users

## ⭐ Support the Project

If Ostium OSINT Browser helps you in your work, feel free to:

- ⭐ **Star** the project on GitHub
- 🔄 **Share** with your colleagues
- 💬 **Contribute** to development
- 📝 **Suggest** improvements
- 🐛 **Report** bugs

<div align="center">

**Developed by [ICAZA](https://github.com/icaza)**

© 2026 Icaza Media - All rights reserved

[⬆ Back to top](#-ostium-osint-browser)

</div>
