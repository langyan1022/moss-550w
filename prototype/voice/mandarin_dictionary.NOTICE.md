# 普通话离线发音词典

`mandarin_dictionary.json.gz` 含词语与成语的读音提示。数据取自 [phrase-pinyin-data 固定版本](https://github.com/mozillazg/phrase-pinyin-data/tree/99b9fa87503f6598c94dd7c083c170b71675410b)。使用 large_pinyin.txt 的校订读音、zdic_cybs.txt 的成语清单和 cc_cedict.txt 的异读资料。构建脚本核对三份输入的 SHA-256，将读音转换为 OmniVoice 数字标调，过滤同词多读条目。本机合成时直接读取压缩词库。

轻声另依据石家庄学院语言文字工作委员会、教务处 2026 年 4 月汇编中的《必读轻声词语表》（印刷页 6–9）。对照原表编号保存带位置的轻声，遇到同形异义使用场合时保留语境优先。[原表 PDF](https://www.sjzc.edu.cn/jwc/atm/1668136466086/20260424105409820.pdf)

上游引用的词典包括[汉典](https://www.zdic.net/)与 [CC-CEDICT](https://cc-cedict.org/wiki/)。CC-CEDICT 由其编者和贡献者提供，采用 [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/)；本项目发布的派生数据集沿用该许可。phrase-pinyin-data 项目另附以下 MIT 许可。

MIT License

Copyright (c) 2017 mozillazg

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
