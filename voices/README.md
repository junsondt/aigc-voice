# 自带声音的来源和许可

这 10 段录音由开源模型 [Kokoro-82M-v1.1-zh](https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh) 合成，不是真人原声。模型使用 Apache-2.0 许可，全文见 [LICENSE](LICENSE)。模型说明里写明，中文训练数据由龙猫数据（LongMaoData）授权提供。

合成用的是 k2-fsa/sherpa-onnx 发布的 `kokoro-int8-multi-lang-v1_1`，之后统一了响度并转成 MP3。

| 名字 | 文件 | 模型里的音色 |
|---|---|---|
| 女声·平稳（默认） | `female-steady.mp3` | `zf_006` |
| 女声·明快 | `female-bright.mp3` | `zf_001` |
| 女声·低沉 | `female-low.mp3` | `zf_019` |
| 女声·舒缓 | `female-gentle.mp3` | `zf_048` |
| 女声·高亮 | `female-high.mp3` | `zf_073` |
| 男声·自然 | `male-natural.mp3` | `zm_010` |
| 男声·低沉 | `male-low.mp3` | `zm_029` |
| 男声·利落 | `male-brisk.mp3` | `zm_013` |
| 男声·舒缓 | `male-gentle.mp3` | `zm_080` |
| 男声·高亮 | `male-high.mp3` | `zm_041` |

每段都读同一句话：

> 大家好，很高兴在这里和你见面。窗外下着小雨，街上的人不多，我泡了一杯热茶，慢慢翻开一本书，准备讲个有趣的故事。
