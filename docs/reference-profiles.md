# ESP 解码参考值（仅文档）

状态：调试阶段参考数据，**不参与运行**。  
代码不读取本文件，也不把参考值硬编码进 panel/gateway/firmware。  
实际固定推流或选型时，仍以设备本地 `frame_done` 的 60 帧统计为准；本文件只用于对照和预选 profile。

## 为什么只放文档

- 固定硬件可以预标定，但参考值依赖固件、解码器、CPU 频率、屏幕和视口；
- 一旦写进代码，就会变成隐式全局配置，容易和本地校准冲突；
- 保留为 MD，便于按型号追加、对比和废弃，不影响运行逻辑。

## 小帧标定标准（保守）

工具和参考值默认按“**最大小帧**”标定，留足余量：

```text
1. 只取 small dirty 帧，排除 full/keyframe；
2. 在项目定义的小帧面积阈值内，取面积最大的小帧；
3. 用该尺寸的解码样本统计 p95/max；
4. safe_small_fps = floor(1000 / (p95 + margin_ms))；
5. 全帧单独统计 safe_full_fps，并走 ACK 门控，不混进小帧值。
```

因此参考值是**小帧上限的保守值**，不是所有脏矩形的平均值。

当前表中的 `avg/p95/max` 是 mixed 统计，**还不是按最大小帧重测的最终 small 参考值**；后续要补：

```text
small_rect_limit
max_small_area
safe_small_fps
safe_full_fps
```

用户如果自己的小帧上限、屏或固件不同，可以自行改算/覆盖当前 profile；工具默认仍按“最大小帧”标准。

## 当前可用样本

| 字段 | 值 |
|---|---|
| profile id | `s3n16r8-espjpeg132-rgb565-492x388` |
| SoC | ESP32-S3 |
| 模组/内存 | N16R8（16MB flash / 8MB PSRAM） |
| CPU | 160MHz（实测启动频率） |
| 解码器 | `espressif/esp_jpeg` 1.3.2 |
| 输出 | RGB565，scale 1/1 |
| 视口 | 492x388 |
| 帧类型 | dirty-rect JPEG（当前为 mixed 统计，待按最大小帧重测） |
| 显示 | 无物理屏；解码后像素读回，**不含真实屏幕刷新** |
| 测量 | 本地 `receive → decode/readback done`，不含网络 |

### 实测（LAN，2026-12-12）

```text
avg:  67–73ms
p95:  125–128ms
max:  210–217ms
safe_fps = floor(1000 / (p95 + 5)) = 7
```

同轮现象：

```text
window_skip: 854
ACK avg:     106ms（被解码阻塞）
实际输出:    10–12fps（ACK 门控模式）
```

## Profile 字段建议

以后按型号追加时，建议至少记录：

```text
profile_id
soc
cpu_mhz
psram
flash
decoder / version
output_format / scale
display / bus
viewport
frame_class（small dirty / large dirty / full keyframe）
small_rect_limit
max_small_area
avg_ms
p95_ms
max_ms
margin_ms
safe_small_fps
safe_full_fps
firmware_version
measured_at
notes
```

## 已知边界

- 没有物理屏幕，当前数据只到“解码完成 + 像素读回”；
- small dirty 与 full keyframe 还没有分开统计；
- JPEG 内容复杂度会影响结果；
- Tailscale/WiFi 不属于本表，属于传输 profile；
- 参考值只用于调试/选型，不能替代设备本地 60 帧校准。

## 使用方式

```text
1. 选型/预判：查本表
2. 首次上板：本地 60 帧 frame_done 校准
3. 运行：以本地校准和实际帧类型为准
4. 新固件/新屏/新解码器：新增 profile，不修改运行代码
```
