idf_component_register(SRCS "main.c" INCLUDE_DIRS "." REQUIRES panel_client PRIV_REQUIRES esp_event esp_wifi esp_netif nvs_flash esp_timer lwip)
