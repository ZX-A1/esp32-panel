idf_component_register(
    SRCS "panel_client.c"
    INCLUDE_DIRS "include"
    REQUIRES espressif__cjson
    PRIV_REQUIRES esp_timer mbedtls
)
