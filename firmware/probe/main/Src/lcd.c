/* ST7701S RGB LCD 驱动（只包含显示相关函数） */

#include "../Inc/lcd.h"
#include "esp_lcd_st7701.h"
#include "esp_log.h"
#include "driver/gpio.h"
#include "esp_lcd_panel_io_additions.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "esp_attr.h"
#include <string.h>
#include "../Inc/lcdfont.h"

static const char *TAG = "RGB_LCD";
esp_lcd_panel_handle_t panel_handle = NULL;                     // 屏幕

/*
 * 三帧缓冲：CPU 写 s_fb[s_back_index]，lcd_flush() 把这一帧交给 LCD。
 * s_display_index 是当前正在显示的缓冲，s_pending_index 是已提交但还没被 LCD 在帧边界取走的缓冲。
 * 剩余的那一块就是下一帧的绘制缓冲，绘制和显示互不阻塞。
 */
static uint16_t *s_fb[3];
static uint8_t s_back_index = 1;
static uint8_t s_display_index = 0;
static uint8_t s_pending_index = 0;
static SemaphoreHandle_t s_frame_sem = NULL;
static volatile bool s_pending = false;
static portMUX_TYPE s_lock = portMUX_INITIALIZER_UNLOCKED;

static bool IRAM_ATTR lcd_frame_complete_cb(esp_lcd_panel_handle_t panel,
                                            const esp_lcd_rgb_panel_event_data_t *event_data,
                                            void *user_ctx)
{
    (void)panel;
    (void)event_data;
    (void)user_ctx;
    BaseType_t woken = pdFALSE;
    bool notify = false;
    portENTER_CRITICAL_ISR(&s_lock);
    if (s_pending)
    {
        s_display_index = s_pending_index;
        s_pending = false;
        notify = true;
    }
    portEXIT_CRITICAL_ISR(&s_lock);
    if (notify)
    {
        xSemaphoreGiveFromISR(s_frame_sem, &woken);
    }
    return woken == pdTRUE;
}

// st7701初始化指令
static const st7701_lcd_init_cmd_t lcd_init_cmds[] = {
    //  {cmd, { data }, data_size, delay_ms}
    {0x11, (uint8_t[]){}, 0, 120}, // Sleep Out

    //{0x36, (uint8_t[]){0x00}, 1, 0},

    {0xFF, (uint8_t[]){0x77, 0x01, 0x00, 0x00, 0x10}, 5, 0},
    {0xC0, (uint8_t[]){0xE9, 0x03}, 2, 0},
    {0xC1, (uint8_t[]){0x12, 0x02}, 2, 0},
    {0xC2, (uint8_t[]){0x31, 0x08}, 2, 0},
    {0xCC, (uint8_t[]){0x10}, 1, 0},

    {0xB0, (uint8_t[]){0x00, 0x0A, 0x13, 0x0E, 0x12, 0x07, 0x05, 0x08, 0x08, 0x1F, 0x07, 0x15, 0x13, 0xE3, 0x2A, 0x11}, 16, 0},
    {0xB1, (uint8_t[]){0x00, 0x0A, 0x12, 0x0E, 0x12, 0x07, 0x04, 0x07, 0x07, 0x1E, 0x04, 0x13, 0x10, 0x23, 0x29, 0x11}, 16, 0},

    {0xFF, (uint8_t[]){0x77, 0x01, 0x00, 0x00, 0x11}, 5, 0},
    {0xB0, (uint8_t[]){0x4D}, 1, 0},
    {0xB1, (uint8_t[]){0x1C}, 1, 0},
    {0xB2, (uint8_t[]){0x07}, 1, 0},
    {0xB3, (uint8_t[]){0x80}, 1, 0},
    {0xB5, (uint8_t[]){0x47}, 1, 0},
    {0xB7, (uint8_t[]){0x85}, 1, 0},
    {0xB8, (uint8_t[]){0x21}, 1, 0},
    {0xB9, (uint8_t[]){0x10}, 1, 0},
    {0xC1, (uint8_t[]){0x78}, 1, 0},
    {0xC2, (uint8_t[]){0x78}, 1, 0},
    {0xD0, (uint8_t[]){0x88}, 1, 0},

    {0xE0, (uint8_t[]){0x00, 0x00, 0x02}, 3, 0},
    {0xE1, (uint8_t[]){0x0B, 0x00, 0x0D, 0x00, 0x0C, 0x00, 0x0E, 0x00, 0x00, 0x44, 0x44}, 11, 0},
    {0xE2, (uint8_t[]){0x33, 0x33, 0x44, 0x44, 0x64, 0x00, 0x66, 0x00, 0x65, 0x00, 0x67, 0x00, 0x00}, 13, 0},
    {0xE3, (uint8_t[]){0x00, 0x00, 0x33, 0x33}, 4, 0},
    {0xE4, (uint8_t[]){0x44, 0x44}, 2, 0},
    {0xE5, (uint8_t[]){0x0C, 0x78, 0xA0, 0xA0, 0x0E, 0x78, 0xA0, 0xA0, 0x10, 0x78, 0xA0, 0xA0, 0x12, 0x78, 0xA0, 0xA0}, 16, 0},

    {0xE6, (uint8_t[]){0x00, 0x00, 0x33, 0x33}, 4, 0},
    {0xE7, (uint8_t[]){0x44, 0x44}, 2, 0},
    {0xE8, (uint8_t[]){0x0D, 0x78, 0xA0, 0xA0, 0x0F, 0x78, 0xA0, 0xA0, 0x11, 0x78, 0xA0, 0xA0, 0x13, 0x78, 0xA0, 0xA0}, 16, 0},

    {0xEB, (uint8_t[]){0x02, 0x00, 0x39, 0x39, 0xEE, 0x44, 0x00}, 7, 0},
    {0xEC, (uint8_t[]){0x00, 0x00}, 2, 0},
    {0xED, (uint8_t[]){0xFF, 0xF1, 0x04, 0x56, 0x72, 0x3F, 0xFF, 0xFF, 0xFF, 0xFF, 0xF3, 0x27, 0x65, 0x40, 0x1F, 0xFF}, 16, 0},

    {0xFF, (uint8_t[]){0x77, 0x01, 0x00, 0x00, 0x00}, 5, 0},

    {0x29, (uint8_t[]){}, 0, 20}, // Display On
};


void lcd_init(void)
{
    // 背光初始化
    if (EXAMPLE_PIN_NUM_BK_LIGHT >= 0)
    {
        ESP_LOGI(TAG, "Turn off LCD backlight");
        gpio_config_t bk_gpio_config = {
            .mode = GPIO_MODE_OUTPUT,
            .pin_bit_mask = 1ULL << EXAMPLE_PIN_NUM_BK_LIGHT};
        ESP_ERROR_CHECK(gpio_config(&bk_gpio_config));
    }

    // 初始化SPI
    ESP_LOGI(TAG, "Install 3-wire SPI panel IO");
    spi_line_config_t line_config = {
        .cs_io_type = IO_TYPE_GPIO, // Set to `IO_TYPE_GPIO` if using GPIO, same to below
        .cs_gpio_num = EXAMPLE_LCD_IO_SPI_CS,
        .scl_io_type = IO_TYPE_GPIO,
        .scl_gpio_num = EXAMPLE_LCD_IO_SPI_SCL,
        .sda_io_type = IO_TYPE_GPIO,
        .sda_gpio_num = EXAMPLE_LCD_IO_SPI_SDA,
        .io_expander = NULL, // Set to NULL if not using IO expander
    };
    esp_lcd_panel_io_3wire_spi_config_t io_config = ST7701_PANEL_IO_3WIRE_SPI_CONFIG(line_config, 0);
    esp_lcd_panel_io_handle_t io_handle = NULL;
    ESP_ERROR_CHECK(esp_lcd_new_panel_io_3wire_spi(&io_config, &io_handle));

    // 初始化
    ESP_LOGI(TAG, "Install ST7701 panel driver");
    esp_lcd_rgb_panel_config_t rgb_config = {
        .clk_src = LCD_CLK_SRC_PLL240M,       // 时钟选择
        .data_width = EXAMPLE_RGB_DATA_WIDTH, // 数据宽度16位RGB565
        // 屏幕漂移（GDMA->LCD FIFO underrun）防护：帧缓冲在 PSRAM，LCD DMA 改用内部 SRAM 的 bounce buffer。
        // IDF 要求帧缓冲大小必须是 bounce buffer 大小的整数倍：480*854 / 42 = 9760 px（约 20.3 行）。
        .bounce_buffer_size_px = LCD_BOUNCE_BUFFER_PX,
        // 官方工程为 IDF 5.4 的 .psram_trans_align = 64；IDF 6.x 中该字段由 dma_burst_size 取代
        .dma_burst_size = 64,
        .de_gpio_num = EXAMPLE_LCD_IO_RGB_DE,
        .pclk_gpio_num = EXAMPLE_LCD_IO_RGB_PCLK,
        .vsync_gpio_num = EXAMPLE_LCD_IO_RGB_VSYNC,
        .hsync_gpio_num = EXAMPLE_LCD_IO_RGB_HSYNC,
        .disp_gpio_num = EXAMPLE_LCD_IO_RGB_DISP,
        .data_gpio_nums = {
            EXAMPLE_LCD_IO_RGB_DATA0,
            EXAMPLE_LCD_IO_RGB_DATA1,
            EXAMPLE_LCD_IO_RGB_DATA2,
            EXAMPLE_LCD_IO_RGB_DATA3,
            EXAMPLE_LCD_IO_RGB_DATA4,
            EXAMPLE_LCD_IO_RGB_DATA5,
            EXAMPLE_LCD_IO_RGB_DATA6,
            EXAMPLE_LCD_IO_RGB_DATA7,
            EXAMPLE_LCD_IO_RGB_DATA8,
            EXAMPLE_LCD_IO_RGB_DATA9,
            EXAMPLE_LCD_IO_RGB_DATA10,
            EXAMPLE_LCD_IO_RGB_DATA11,
            EXAMPLE_LCD_IO_RGB_DATA12,
            EXAMPLE_LCD_IO_RGB_DATA13,
            EXAMPLE_LCD_IO_RGB_DATA14,
            EXAMPLE_LCD_IO_RGB_DATA15,
        },
        .timings = {
            .pclk_hz = EXAMPLE_LCD_PIXEL_CLOCK_HZ,
            .h_res = EXAMPLE_LCD_H_RES,
            .v_res = EXAMPLE_LCD_V_RES,
            .hsync_pulse_width = EXAMPLE_HSYNC_PULSE_WIDTH,
            .hsync_back_porch = EXAMPLE_HSYNC_BACK_PORCH,
            .hsync_front_porch = EXAMPLE_HSYNC_FRONT_PORCH,
            .vsync_pulse_width = EXAMPLE_VSYNC_PULSE_WIDTH,
            .vsync_back_porch = EXAMPLE_VSYNC_BACK_PORCH,
            .vsync_front_porch = EXAMPLE_VSYNC_FRONT_PORCH,
            .flags = {
                // 由于一些 LCD 可以通过硬件引脚或者软件命令配置这些参数，需要确保它们与配置保持一致，但通常情况下均为 `0`
                .hsync_idle_low = 0,      // HSYNC 信号空闲时的电平，0：高电平，1：低电平
                .vsync_idle_low = 0,      // VSYNC 信号空闲时的电平，0 表示高电平，1：低电平
                .de_idle_high = 0,        // DE 信号空闲时的电平，0：高电平，1：低电平
                .pclk_active_neg = false, // 时钟信号的有效边沿，0：上升沿有效，1：下降沿有效
                .pclk_idle_high = 0,      // PCLK 信号空闲时的电平，0：高电平，1：低电平
            },
        },
        .num_fbs = 3,
        .flags.fb_in_psram = true,
    };

    // SPI命令结构体
    st7701_vendor_config_t vendor_config = {
        .rgb_config = &rgb_config,
        .init_cmds = lcd_init_cmds, // Uncomment these line if use custom initialization commands
        .init_cmds_size = sizeof(lcd_init_cmds) / sizeof(st7701_lcd_init_cmd_t),
        .flags = {
            .auto_del_panel_io = 0, /**
                                     * Set to 1 if panel IO is no longer needed after LCD initialization.
                                     * If the panel IO pins are sharing other pins of the RGB interface to save GPIOs,
                                     * Please set it to 1 to release the pins.
                                     */
            .mirror_by_cmd = 1,     // Set to 0 if `auto_del_panel_io` is enabled
        },
    };

    // 屏幕控制结构体
    const esp_lcd_panel_dev_config_t panel_config = {
        .reset_gpio_num = EXAMPLE_LCD_IO_RST,
        .rgb_ele_order = LCD_RGB_ELEMENT_ORDER_RGB,
        .bits_per_pixel = EXAMPLE_LCD_BIT_PER_PIXEL,
        .vendor_config = &vendor_config,
    };

    // 初始化ST7701S
    ESP_ERROR_CHECK(esp_lcd_new_panel_st7701(io_handle, &panel_config, &panel_handle));
    ESP_ERROR_CHECK(esp_lcd_panel_reset(panel_handle));
    ESP_ERROR_CHECK(esp_lcd_panel_init(panel_handle));
    esp_lcd_panel_disp_on_off(panel_handle, true);

    /* 三缓冲初始化：拿三个帧缓冲地址，注册“帧边界已切到新缓冲”的回调 */
    s_frame_sem = xSemaphoreCreateBinary();
    if (s_frame_sem == NULL)
    {
        ESP_LOGE(TAG, "Failed to create frame semaphore");
        return;
    }
    esp_lcd_rgb_panel_event_callbacks_t cbs = {
        .on_frame_buf_complete = lcd_frame_complete_cb,
    };
    ESP_ERROR_CHECK(esp_lcd_rgb_panel_register_event_callbacks(panel_handle, &cbs, NULL));

    void *fb0 = NULL;
    void *fb1 = NULL;
    void *fb2 = NULL;
    ESP_ERROR_CHECK(esp_lcd_rgb_panel_get_frame_buffer(panel_handle, 3, &fb0, &fb1, &fb2));
    s_fb[0] = (uint16_t *)fb0;
    s_fb[1] = (uint16_t *)fb1;
    s_fb[2] = (uint16_t *)fb2;

    /* 三块缓冲先都清成黑色，避免首次切换前显示 PSRAM 里的随机内容 */
    uint32_t fb_pixels = EXAMPLE_LCD_H_RES * EXAMPLE_LCD_V_RES;
    for (uint32_t i = 0; i < fb_pixels; i++)
    {
        s_fb[0][i] = 0;
        s_fb[1][i] = 0;
        s_fb[2][i] = 0;
    }
    /* 把当前正在显示的 fbs[0] 写回 PSRAM */
    esp_lcd_panel_draw_bitmap(panel_handle, 0, 0, EXAMPLE_LCD_H_RES, EXAMPLE_LCD_V_RES, s_fb[0]);
    s_display_index = 0;
    s_back_index = 1;
    s_pending = false;

    if (EXAMPLE_PIN_NUM_BK_LIGHT >= 0)
    {
        ESP_LOGI(TAG, "Turn on LCD backlight");
        gpio_set_level(EXAMPLE_PIN_NUM_BK_LIGHT, EXAMPLE_LCD_BK_LIGHT_ON_LEVEL);
    }

    ESP_LOGI(TAG, "LCD init done");
}

void lcd_draw_point(uint16_t x, uint16_t y, uint16_t color)
{
    if (x >= EXAMPLE_LCD_H_RES || y >= EXAMPLE_LCD_V_RES)
    {
        return;
    }
    s_fb[s_back_index][(uint32_t)y * EXAMPLE_LCD_H_RES + x] = color;
}

void lcd_clear(uint16_t color)
{
    uint32_t count = EXAMPLE_LCD_H_RES * EXAMPLE_LCD_V_RES;
    uint16_t *fb = s_fb[s_back_index];
    for (uint32_t i = 0; i < count; i++)
    {
        fb[i] = color;
    }
}

void lcd_fill(uint16_t x0, uint16_t y0, uint16_t x1, uint16_t y1, uint16_t color)
{
    if (x1 >= EXAMPLE_LCD_H_RES || y1 >= EXAMPLE_LCD_V_RES || x0 > x1 || y0 > y1)
    {
        return;
    }

    uint16_t *fb = s_fb[s_back_index];
    for (uint32_t y = y0; y <= y1; y++)
    {
        uint16_t *row = &fb[y * EXAMPLE_LCD_H_RES];
        for (uint32_t x = x0; x <= x1; x++)
        {
            row[x] = color;
        }
    }
}

void lcd_draw_line(uint16_t x1, uint16_t y1, uint16_t x2, uint16_t y2, uint16_t color)
{
    uint16_t t;
    int xerr = 0, yerr = 0, delta_x, delta_y, distance;
    int incx, incy, row, col;
    delta_x = x2 - x1; /* 计算坐标增量 */
    delta_y = y2 - y1;
    row = x1;
    col = y1;

    if (delta_x > 0)
    {
        incx = 1; /* 设置单步方向 */
    }
    else if (delta_x == 0)
    {
        incx = 0; /* 垂直线 */
    }
    else
    {
        incx = -1;
        delta_x = -delta_x;
    }

    if (delta_y > 0)
    {
        incy = 1;
    }
    else if (delta_y == 0)
    {
        incy = 0; /* 水平线 */
    }
    else
    {
        incy = -1;
        delta_y = -delta_y;
    }

    if (delta_x > delta_y)
    {
        distance = delta_x; /* 选取基本增量坐标轴 */
    }
    else
    {
        distance = delta_y;
    }

    for (t = 0; t <= distance; t++) /* 画线输出 */
    {
        lcd_draw_point(row, col, color); /* 画点 */
        xerr += delta_x;
        yerr += delta_y;

        if (xerr > distance)
        {
            xerr -= distance;
            row += incx;
        }

        if (yerr > distance)
        {
            yerr -= distance;
            col += incy;
        }
    }
}

void lcd_draw_rectangle(uint16_t x0, uint16_t y0, uint16_t x1, uint16_t y1, uint16_t color)
{
    lcd_draw_line(x0, y0, x1, y0, color);
    lcd_draw_line(x0, y0, x0, y1, color);
    lcd_draw_line(x0, y1, x1, y1, color);
    lcd_draw_line(x1, y0, x1, y1, color);
}

void lcd_show_char(uint16_t x, uint16_t y, char ch, uint16_t fc, uint16_t bc, uint8_t size, uint8_t mode)
{
    uint8_t temp, t1, t;
    uint16_t x0 = x;
    uint8_t csize = 0;
    uint8_t *pfont = NULL;
    uint8_t sizex = size / 2;
    if (ch < ' ' || ch > '~')
        return;
    uint8_t num = (uint8_t)ch - ' ';

    csize = (sizex / 8 + ((sizex % 8) ? 1 : 0)) * size; /* 得到字体一个字符对应点阵集所占的字节数 */

    switch (size)
    {
    case 12:
        pfont = (uint8_t *)ascii_1206[(uint8_t)num]; /* 调用1206字体 */
        break;

    case 16:
        pfont = (uint8_t *)ascii_1608[(uint8_t)num]; /* 调用1608字体 */
        break;

    case 24:
        pfont = (uint8_t *)ascii_2412[(uint8_t)num]; /* 调用2412字体 */
        break;

    case 32:
        pfont = (uint8_t *)ascii_3216[(uint8_t)num]; /* 调用3216字体 */
        break;

    default:
        return;
    }

    if (pfont == NULL)
    {
        return;
    }

    for (t = 0; t < csize; t++)
    {
        temp = pfont[t]; /* 获取字符的点阵数据 */

        for (t1 = 0; t1 < 8; t1++) /* 一个字节8个点 */
        {
            if (temp & (0x01 << t1)) /* 有效点,需要显示 */
            {
                lcd_draw_point(x, y, fc); /* 画点出来,要显示这个点 */
            }
            else if (mode == 0) /* 无效点,不显示 */
            {
                lcd_draw_point(x, y, bc); /* 画背景色,相当于这个点不显示(注意背景色由全局变量控制) */
            }

            x++;

            if (x >= EXAMPLE_LCD_H_RES)
                return; /* 超区域了 */

            if ((x - x0) == sizex) /* 显示完一列了? */
            {
                x = x0; /* y坐标复位 */
                y++;    /* x坐标递增 */

                if (y >= EXAMPLE_LCD_V_RES)
                {
                    return; /* x坐标超区域了 */
                }

                break;
            }
        }
    }
}

void lcd_show_string(uint16_t x, uint16_t y, const char *str, uint16_t fc, uint16_t bc, uint8_t size, uint8_t mode)
{
    while (*str != '\0')
    {
        lcd_show_char(x, y, *str, fc, bc, size, mode);
        x += size / 2;
        str++;
    }
}

void lcd_show_picture(uint16_t x, uint16_t y, uint16_t width, uint16_t height, const uint8_t *pic)
{
    if (pic == NULL || x + width > EXAMPLE_LCD_H_RES || y + height > EXAMPLE_LCD_V_RES)
    {
        return;
    }

    /* 输入为 RGB565 大端字节序，帧缓冲按小端存放 */
    uint16_t *fb = s_fb[s_back_index];
    for (uint32_t row = 0; row < height; row++)
    {
        uint16_t *dst = &fb[(y + row) * EXAMPLE_LCD_H_RES + x];
        const uint8_t *src = pic + row * width * 2;
        for (uint32_t col = 0; col < width; col++)
        {
            dst[col] = (uint16_t)((src[col * 2] << 8) | src[col * 2 + 1]);
        }
    }
}

/* 返回当前用于绘制的后台帧缓冲地址（RGB565，480*854 个 uint16_t） */
uint16_t *lcd_get_back_buffer(void)
{
    return s_fb[s_back_index];
}

/*
 * 把当前正在显示的整帧复制到后台缓冲，作为局部绘制的背景。
 * 只有需要“在上一帧画面上叠加一部分内容”时才需要调用；如果本来就要整屏重画或 lcd_clear，则不用调。
 */
void lcd_copy_previous_frame(void)
{
    if (s_fb[s_back_index] == NULL)
    {
        return;
    }

    /*
     * “上一帧”指上一张已经提交的合成画面，不一定是已经扫描到屏幕上的画面：
     * 如果上一帧还在 s_pending_index 里等待下一个帧边界，就复制它；
     * 否则复制当前正在显示的 s_display_index。这样连续到达的脏矩形不会回退到更早的旧帧。
     */
    uint8_t src = s_pending ? s_pending_index : s_display_index;
    memcpy(s_fb[s_back_index], s_fb[src],
           (size_t)EXAMPLE_LCD_H_RES * EXAMPLE_LCD_V_RES * sizeof(uint16_t));
}

/*
 * 把当前画好的后台帧缓冲提交给 LCD，并立刻切换到下一块空闲缓冲。
 * 如果上一帧还没被 LCD 在帧边界取走，会先等它取走，保证不会写坏正在显示的缓冲。
 * 每次画完一帧调用一次。不要在 ISR 里调用。
 */
void lcd_flush(void)
{
    if (s_frame_sem == NULL || s_fb[s_back_index] == NULL)
    {
        return;
    }

    if (s_pending)
    {
        /* 上一帧还没被取走：等它到帧边界，释放出新的空闲缓冲 */
        xSemaphoreTake(s_frame_sem, portMAX_DELAY);
    }
    else
    {
        /* 丢掉之前已经完成的旧通知 */
        xSemaphoreTake(s_frame_sem, 0);
    }

    uint8_t submitted = s_back_index;
    ESP_ERROR_CHECK(esp_lcd_panel_draw_bitmap(panel_handle, 0, 0,
                                              EXAMPLE_LCD_H_RES, EXAMPLE_LCD_V_RES,
                                              s_fb[submitted]));

    taskENTER_CRITICAL(&s_lock);
    s_pending_index = submitted;
    s_pending = true;
    /* 三块缓冲里，除了“正在显示”和“刚提交”的那块，剩下的一块就是下一帧的后台缓冲 */
    for (uint8_t i = 0; i < 3; i++)
    {
        if (i != s_display_index && i != submitted)
        {
            s_back_index = i;
            break;
        }
    }
    taskEXIT_CRITICAL(&s_lock);
}
