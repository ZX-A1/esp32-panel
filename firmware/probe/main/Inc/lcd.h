#ifndef __LCD_H
#define __LCD_H

#include <stdint.h>
#include "driver/gpio.h"
#include "esp_lcd_panel_ops.h"
#include "esp_lcd_panel_rgb.h"

/* ======================== 屏幕参数 ======================== */
#define EXAMPLE_LCD_H_RES (480)
#define EXAMPLE_LCD_V_RES (854)
#define EXAMPLE_RGB_DATA_WIDTH (16)
#define EXAMPLE_LCD_BIT_PER_PIXEL (16)

/* 帧缓冲在 PSRAM，bounce buffer 大小必须能整除 480*854 = 409920 px */
#define LCD_BOUNCE_BUFFER_PX ((EXAMPLE_LCD_H_RES * EXAMPLE_LCD_V_RES) / 42)

/* ======================== 接线 GPIO ======================== */
/* 3 线 SPI：ST7701 初始化 */
#define EXAMPLE_LCD_IO_SPI_CS  (GPIO_NUM_11)
#define EXAMPLE_LCD_IO_SPI_SCL (GPIO_NUM_47)
#define EXAMPLE_LCD_IO_SPI_SDA (GPIO_NUM_48)

/* RGB 同步/时钟信号 */
#define EXAMPLE_LCD_IO_RGB_DISP  (-1) /* 未使用 */
#define EXAMPLE_LCD_IO_RGB_VSYNC (GPIO_NUM_45)
#define EXAMPLE_LCD_IO_RGB_HSYNC (GPIO_NUM_46)
#define EXAMPLE_LCD_IO_RGB_DE    (GPIO_NUM_9)
#define EXAMPLE_LCD_IO_RGB_PCLK  (GPIO_NUM_0)

/* RGB565 数据线：B0~B4 -> DATA0~4，G0~G5 -> DATA5~10，R0~R4 -> DATA11~15 */
#define EXAMPLE_LCD_IO_RGB_DATA0  (GPIO_NUM_38) /* B0 */
#define EXAMPLE_LCD_IO_RGB_DATA1  (GPIO_NUM_17) /* B1 */
#define EXAMPLE_LCD_IO_RGB_DATA2  (GPIO_NUM_18) /* B2 */
#define EXAMPLE_LCD_IO_RGB_DATA3  (GPIO_NUM_8)  /* B3 */
#define EXAMPLE_LCD_IO_RGB_DATA4  (GPIO_NUM_3)  /* B4 */
#define EXAMPLE_LCD_IO_RGB_DATA5  (GPIO_NUM_41) /* G0 */
#define EXAMPLE_LCD_IO_RGB_DATA6  (GPIO_NUM_7)  /* G1 */
#define EXAMPLE_LCD_IO_RGB_DATA7  (GPIO_NUM_40) /* G2 */
#define EXAMPLE_LCD_IO_RGB_DATA8  (GPIO_NUM_15) /* G3 */
#define EXAMPLE_LCD_IO_RGB_DATA9  (GPIO_NUM_39) /* G4 */
#define EXAMPLE_LCD_IO_RGB_DATA10 (GPIO_NUM_16) /* G5 */
#define EXAMPLE_LCD_IO_RGB_DATA11 (GPIO_NUM_4)  /* R0 */
#define EXAMPLE_LCD_IO_RGB_DATA12 (GPIO_NUM_2)  /* R1 */
#define EXAMPLE_LCD_IO_RGB_DATA13 (GPIO_NUM_5)  /* R2 */
#define EXAMPLE_LCD_IO_RGB_DATA14 (GPIO_NUM_42) /* R3 */
#define EXAMPLE_LCD_IO_RGB_DATA15 (GPIO_NUM_6)  /* R4 */

/* 复位与背光 */
#define EXAMPLE_LCD_IO_RST        (GPIO_NUM_10)
#define EXAMPLE_PIN_NUM_BK_LIGHT  (GPIO_NUM_1)
#define EXAMPLE_LCD_BK_LIGHT_ON_LEVEL (1)

/* ======================== RGB 时序 ======================== */
/* 530 x 876 total pixels at 4.6428 MHz -> about 10 Hz panel refresh. */
#define EXAMPLE_LCD_PIXEL_CLOCK_HZ (4642800)
#define EXAMPLE_HSYNC_PULSE_WIDTH  2
#define EXAMPLE_HSYNC_BACK_PORCH   8
#define EXAMPLE_HSYNC_FRONT_PORCH  40
#define EXAMPLE_VSYNC_PULSE_WIDTH  2
#define EXAMPLE_VSYNC_BACK_PORCH   8
#define EXAMPLE_VSYNC_FRONT_PORCH  12

extern esp_lcd_panel_handle_t panel_handle;

/* ======================== 显示函数 ======================== */
/*
 * 使用三帧缓冲：所有绘制函数都画到后台帧缓冲，画完一帧后调用 lcd_flush() 提交。
 * 解码器可以直接用 lcd_get_back_buffer() 返回的地址做 RGB565 解码输出，省掉一次整帧拷贝。
 * 例：lcd_clear(BLACK); lcd_show_string(...); lcd_flush();
 */

/* 初始化 LCD（ST7701 + RGB 面板） */
void lcd_init(void);

/* 全屏清成指定颜色 */
void lcd_clear(uint16_t color);

/* 填充矩形区域，坐标 x0,y0 到 x1,y1 均包含 */
void lcd_fill(uint16_t x0, uint16_t y0, uint16_t x1, uint16_t y1, uint16_t color);

/* 画一个像素 */
void lcd_draw_point(uint16_t x, uint16_t y, uint16_t color);

/* 画直线（含两个端点） */
void lcd_draw_line(uint16_t x0, uint16_t y0, uint16_t x1, uint16_t y1, uint16_t color);

/* 画矩形边框，坐标 x0,y0 到 x1,y1 均包含 */
void lcd_draw_rectangle(uint16_t x0, uint16_t y0, uint16_t x1, uint16_t y1, uint16_t color);

/* 显示单个 ASCII 字符；size = 12/16/24/32；mode = 1 叠加，0 非叠加 */
void lcd_show_char(uint16_t x, uint16_t y, char ch, uint16_t fc, uint16_t bc, uint8_t size, uint8_t mode);

/* 显示 ASCII 字符串 */
void lcd_show_string(uint16_t x, uint16_t y, const char *str, uint16_t fc, uint16_t bc, uint8_t size, uint8_t mode);

/* 显示图片：pic 为 RGB565 大端字节序（每个像素高字节在前），width x height */
void lcd_show_picture(uint16_t x, uint16_t y, uint16_t width, uint16_t height, const uint8_t *pic);

/* 获取当前后台帧缓冲（RGB565，480*854 像素，小端 uint16_t） */
uint16_t *lcd_get_back_buffer(void);

/* 把上一帧显示内容复制到后台缓冲：做局部绘制（例如只显示 240x427 的图片）且想保留其余画面时先调一次 */
void lcd_copy_previous_frame(void);

/* 提交当前这一帧；每画完一帧调用一次。只有上一帧还未被 LCD 取走时才会阻塞等待 */
void lcd_flush(void);

/* ======================== 颜色 ======================== */
#define WHITE  0xFFFF
#define BLACK  0x0000
#define BLUE   0x001F
#define BRED   0xF81F
#define GRED   0xFFE0
#define GBLUE  0x07FF
#define RED    0xF800
#define MAGENTA 0xF81F
#define GREEN  0x07E0
#define CYAN   0x7FFF
#define YELLOW 0xFFE0
#define BROWN  0xBC40
#define BRRED  0xFC07
#define GRAY   0x8430
#define DARKBLUE 0x01CF
#define LIGHTBLUE 0x7D7C
#define GRAYBLUE 0x5458
#define LIGHTGREEN 0x841F
#define LGRAY  0xC618
#define LGRAYBLUE 0xA651
#define LBBLUE 0x2B12

#define RGB565(r, g, b) (((r & 0xF8) << 8) | ((g & 0xFC) << 3) | (b >> 3))
#define RGB(r, g, b) RGB565(r, g, b)

#endif /* __LCD_H */
