# 网页字体

本轮按照用户提出的 Claude 气质调整，使用可随网站发布的开源字体，并非复制或声称使用 Claude 专用字体文件。

- 中文展示字：Noto Serif SC（思源宋体同源系列），用于固定标题和少量说明。
- 英文、品牌字与金额：Lora。
- 正文、文件名和表单：系统无衬线字体，中文优先 PingFang SC / Microsoft YaHei。

字体来自 Google Fonts CSS API，源项目为 <https://github.com/google/fonts/tree/main/ofl/notoserifsc> 和 <https://github.com/google/fonts/tree/main/ofl/lora>，附带各自 OFL 许可证。两个 WOFF2 均为支持 400–500 字重的可变字体子集，总计约 160 KiB；页面只从本站加载，不在运行时访问 Google。

中文子集覆盖当前网页的固定文字，英文子集覆盖基本拉丁字符及金额符号。新增中文展示文案后需更新子集，缺字时退回本机宋体；顾客文件名、姓名和备注使用完整系统字体。资源信息见 `sources.json`。
