# tyt万能播放器

Windows 万能播放器：支持**全部视频、音频格式**（共 208 种扩展名），以及网络直连视频、m3u8、rtsp 等流。UI 为苹果风格深色界面（毛玻璃半透明面板、圆角、细分割线、克制蓝色强调，质感参考 Apple TV / QuickTime），只是风格，不使用苹果商标、logo 或素材。

## 支持格式

- 视频（113 种）：MP4 / M4V / M4P / MOV / QT / AVI / MKV / MK3D / WEBM / FLV / F4V / F4P / TS / M2TS / MTS / M2T / TP / TRP / VOB / VRO / EVOB / EVO / MPG / MPEG / MPE / M1V / M2V / MPV / 3GP / 3G2 / 3GPP / 3GP2 / RM / RMVB / WMV / ASF / DIVX / GVI / VP6 / OGV / OGM / OGX / MXF / GXF / NUT / IVF / OBU / AMV / MTV / ROQ / BIK / BIK2 / SMK / NSV / PVA / M3U8 / SWF / DVR-MS / WTV / TOD / MOD / REC / M2P / PES / MJ2 / PSP / AVS / CAVS / DV / DIF / FLI / FLC / CEL / GIF / APNG / MNG / SSIF / BDAV / H261 / H263 / H264 / 264 / HEVC / H265 / 265 / AVC / VC1 / RCV / MJPG / YUV / BFI / C93 / CPK / DSICIN / DXA / EA / IDCIN / IPMOVIE / LVF / MVE / RL2 / SIFF / SMJPEG / SOL / THP / TIERTEX / TXD / VMD / VQA / WC3 / WSVQA / XMV / YOP
- 音频（87 种）：MP3 / MP2 / MP1 / MPA / MPGA / WAV / WAVE / BWF / RF64 / W64 / FLAC / APE / APL / MAC / AAC / ADTS / M4A / M4B / M4R / ALAC / OGG / OGA / OPUS / SPX / WMA / AIFF / AIF / AIFC / AU / SND / RA / AMR / AWB / DTS / DTSHD / AC3 / EAC3 / EC3 / MKA / TTA / WV / SHN / DSF / DFF / CAF / VOC / VOX / MID / MIDI / KAR / RMI / AA / AAX / ACT / AEA / AT3 / OMA / OMG / ATRAC / DSS / DVF / GSM / G722 / G726 / ILBC / LATM / LOAS / MLP / THD / MMF / MPC / MPP / MP+ / QCP / SBC / SOX / VQF / XA / WSAUD / XVAG / DFPWM / RSO / SVAG / PCM / F4A / F4B / 3GA
- 播放列表（8 种）：M3U / PLS / ASX / WVX / WMX / RAM / STRM / XSPF

直播订阅源：打开/添加/拖入/文件夹扫描到 m3u 或 txt 直播订阅文件，或在打开网址里粘贴 m3u/txt 订阅链接，会新建一个以文件原名命名的列表（同名列表再次导入更新内容），保留分组（m3u 的 group-title、txt 的 `#genre#`），只显示频道名称不显示频道地址（悬停可见），点击频道名播放；同名频道多线路保留，UTF-8/GBK 中文不乱码。本地 m3u8 若是单条 HLS 直播流直接播放，若是频道清单按订阅导入；网络 m3u8 地址是直播流直接播放。其余播放列表（PLS/ASX 等）展开条目播放。

清单外或无扩展名的文件，打开/拖入/双击传入时也会按内容探测尝试播放（libav 能打开就播），播不了会明确提示，不会静默忽略。文件夹扫描只收清单内媒体，避免杂文件塞满播放列表。网络地址无扩展名时按 Content-Type 和文件头探测，HLS/TS 自动走深库存中继，其余直连探测播放。

诚实说明：`.cue` 是索引文件不是媒体本身，不在清单内（它指向的音频文件可直接播）；MIDI（.mid/.midi/.kar）需要合成器，libav 没有 MIDI 解码器，打开会明确报错，也没有做文件关联。加密/DRM 文件（如受保护的 .m4p/.aax）同样无法解码。字幕扩展名（srt/ass/ssa/vtt 等）单独处理，不混入媒体清单，目前解析外挂 .srt。

## 内核（诚实说明）

内核是 ijkplayer。Windows 没有官方 ijkplayer 内核（官方只有安卓/iOS，酷9 的 `.so` 不能在 Windows x64 运行），本程序复用 winbox-pro4 已验证的程序内 libav 管线按 ijkplayer 方式实现：FFmpeg/libav 解复用、D3D11VA 硬件解码优先（失败才软解并写日志）、WASAPI 音频、音频时钟为主、只丢过期帧、队列背压。只保留这一个内核，没有单独进程，画面内嵌在程序窗口内。

流畅做法：本地文件直连 libav 打开（不走中继）；网络 ts/m3u8 走本地深库存中继（队头分片优先、并行 Range 分片、交付不被播放列表阻塞）；自动跟随 Windows 系统代理（开 v2ray/Clash 走代理、关了回直连），本地文件不走代理。

## 功能

- 打开文件 / 文件夹 / 网址，拖拽文件或文件夹进窗口直接播，双击视频/音频文件用本程序打开（安装时关联 203 种扩展名）
- 多播放列表：可建多个命名列表（新建/切换/重命名/删除，至少保留一个），同一个视频可同时在多个列表里（右键「添加到列表」，已在的打勾）；每个列表独立顺序/清空/保活，自动下一集按播放所在列表走；旧单列表数据自动迁移为「默认列表」
- 备注：右键给视频起备注名（无长度限制，只在程序里显示，不改原文件名，没备注显示原名）
- 截图：播放中点「📷 截图」或 Ctrl+S，当前画面按视频原始分辨率存 PNG 到「图片/tyt-player」，文件名带片名（备注优先）+ 时间戳；外挂字幕正在显示时一并截入；暂停时也能截
- 搜索：顶栏搜索框按备注名/原文件名/频道名/分组搜索所有播放列表与历史（大小写不敏感），同一视频只出一条结果并标明所在列表，点击直接播放，右键可备注/添加到列表/看媒体信息；无结果明确提示「没有找到」
- 播放模式：顺序/列表循环/单曲循环/随机（随机不连播同一首），控制栏切换并记忆；播放列表条目可拖拽排序，顺序持久化
- 媒体信息：右键或控制栏「ⓘ 信息」查看分辨率/编码/时长/码率/文件大小/路径；设置/关于里有快捷键一览
- 播放列表（自然排序、双击播放、播完自动下一集）、最近播放历史与续播
- 进度条从 0 开始、显示缓冲、拖拽 seek；暂停/停止/上一集/下一集；音量与静音恢复；倍速 0.5–2.0；画面比例；外挂字幕同名 `.srt` 自动加载（可手动加载、开关）
- 视频全屏铺满屏幕、Esc 退出、右下角恢复按钮鼠标移过去才显示；全屏移动鼠标显示半透明进度条（可拖动调进度、显示时间与音量）和鼠标，静止几秒后一起淡出；双击画面全屏，空格暂停，方向键快进/音量，画面上滚轮调音量（全屏同样可用）
- 打开程序恢复上一次的视频为暂停待播（显示名称与记忆位置，不自动播放，点播放键才从记忆位置续播；设置/关于里可关，默认开；双击文件打开时以双击文件为准直接播放，上次文件已失效则提示并停在空状态）
- 记忆历史、播放列表、音量、倍速；卸载保留历史/播放列表（数据在安装目录 `data`，卸载只删程序文件）
- 诊断日志 `logs/player.log`（东八区）：起播耗时、首帧/首音、fps、丢帧、音画差、缓冲、硬解/软解、seek 落点

未做：内嵌字幕轨/多音轨切换（只有外挂 .srt）。

## 构建与发布

GitHub Actions（Windows）构建 NSIS 安装包，发布 tag 用北京时间 + 提交号前 6 位，关于页显示提交 id 前 6 位与发布页地址。发版前 CI 自测门：打包后程序真启动截图、本地 mp4/mkv/ts/avi/mp3/flac 及无扩展名样本经真实宿主播放（帧推进、进度从 0、seek、暂停冻结、静音恢复、倍速、播完事件、关闭无残留），不过不发版。CI 无显卡，硬件解码需实机确认。

发布页：https://github.com/9602894/tyt-player/releases

## 许可

本仓库自有代码 MIT。FFmpeg 组件按其 LGPL/GPL 许可分发，源码见 https://ffmpeg.org 。
