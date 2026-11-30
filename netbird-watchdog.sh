#!/bin/bash
LOG="/var/log/netbird-watchdog.log"
CHECK_INTERVAL=120
RETRY_INTERVAL=10
RETRY_COUNT=3
MIN_RESTART_INTERVAL=120
ENABLE_SSH_WATCHDOG=1
ENABLE_NETBIRD_WATCHDOG=1
MAX_LOG_SIZE=10485760
KEEP_LOG_SIZE=9437184
NETBIRD_EXPECTED_PATH="/usr/bin/netbird"
NETBIRD_BIN_OK=0
last_restart_time_netbird=0
last_restart_time_ssh=0

log() {
    if [[ -f "$LOG" ]]; then
        local size
        size=$(stat -c %s "$LOG" 2>/dev/null || echo 0)
        if (( size > MAX_LOG_SIZE )); then
            tail -c $KEEP_LOG_SIZE "$LOG" > "${LOG}.tmp" && mv "${LOG}.tmp" "$LOG"
            echo "$(date '+%F %T') — Лог обрезан" >> "$LOG"
        fi
    fi
    echo "$(date '+%F %T') — $1" | tee -a "$LOG"
}

########################################
### ENSURE REQUIRED PACKAGES
########################################
ensure_required_packages() {
    if command -v file >/dev/null 2>&1; then
        log "✔ Утилита 'file' уже доступна"
        return 0
    fi

    log "Пакет 'file' не найден — устанавливаем"

    if ! apt-get update -qq >/dev/null 2>&1; then
        log "⚠ apt-get update завершился с ошибкой — продолжаем"
    fi

    if DEBIAN_FRONTEND=noninteractive apt-get install -y -qq file >/dev/null 2>&1; then
        if command -v file >/dev/null 2>&1; then
            log "✔ Пакет 'file' установлен успешно"
            return 0
        else
            log "❌ apt завершился успешно, но команда 'file' всё ещё не найдена"
            return 1
        fi
    else
        log "❌ Не удалось установить пакет 'file'"
        return 1
    fi
}

########################################
### SSH WATCHDOG
########################################
check_ssh() {
    for i in $(seq 1 $RETRY_COUNT); do
        local running=0 portok=0 active=0
        pgrep -x sshd >/dev/null 2>&1 && running=1
        (ss -lnt | grep -q "0.0.0.0:22" || ss -lnt | grep -q "\*:22") && portok=1
        state=$(systemctl show -p ActiveState ssh | cut -d= -f2)
        [[ "$state" == "active" ]] && active=1
        if [[ $running -eq 1 && $portok -eq 1 && $active -eq 1 ]]; then
            return 0
        fi
        log "SSH проверка #$i: running=$running port=$portok active=$active → ошибка (возможно, только localhost), повтор через $RETRY_INTERVAL сек"
        sleep $RETRY_INTERVAL
    done
    return 1
}

fix_ssh() {
    local now delta
    now=$(date +%s)
    delta=$((now - last_restart_time_ssh))
    (( delta < MIN_RESTART_INTERVAL )) && return
    last_restart_time_ssh=$now
    log "Восстанавливаем SSH"

    if grep -q "^ListenAddress" /etc/ssh/sshd_config; then
        sed -i '/^ListenAddress/d' /etc/ssh/sshd_config
        log "Удалена строка ListenAddress из /etc/ssh/sshd_config (теперь по умолчанию на всех интерфейсах)"
    else
        log "ListenAddress не найдена в sshd_config — пропускаем"
    fi

    systemctl enable ssh >/dev/null 2>&1
    iptables -D INPUT -p tcp --dport 22 -j DROP 2>/dev/null
    iptables -I INPUT 1 -p tcp --dport 22 -j ACCEPT 2>/dev/null
    ufw allow ssh >/dev/null 2>&1
    ufw reload >/dev/null 2>&1
    systemctl restart ssh >/dev/null 2>&1

    sleep 2
    if check_ssh; then
        log "SSH восстановлен успешно (прослушивает на 0.0.0.0:22)"
    else
        log "ОШИБКА: SSH не удалось восстановить! Проверьте /etc/ssh/sshd_config и логи (journalctl -u ssh)"
    fi
}

########################################
### SYSTEMD-NETWORKD FIX FOR WIRELESS
########################################
check_and_fix_systemd_networkd() {
    local wireless_config="/etc/systemd/network/30-wireless.network"
    local fixed=0

    if [[ ! -f "$wireless_config" ]]; then
        log "systemd-networkd: конфиг wireless не найден — пропускаем"
        return
    fi

    if grep -q "^\[Match\]" "$wireless_config" && grep -q "^Name=w\*" "$wireless_config"; then
        log "systemd-networkd: обнаружено агрессивное правило Name=w* — исправляем"

        cp "$wireless_config" "${wireless_config}.bak.$(date +%s)"
        log "systemd-networkd: создан бэкап ${wireless_config}.bak.*"

        sed -i 's/^Name=w\*$/Name=wlan* wlp*/' "$wireless_config"
        log "systemd-networkd: изменено правило Name=w* → Name=wlan* wlp*"
        fixed=1
    fi

    for net_file in /etc/systemd/network/*.network; do
        [[ ! -f "$net_file" ]] && continue
        [[ "$net_file" == "$wireless_config" ]] && continue

        if grep -q "^\[Match\]" "$net_file" && grep -q "^Name=w\*" "$net_file"; then
            log "systemd-networkd: обнаружено Name=w* в $net_file — исправляем"
            cp "$net_file" "${net_file}.bak.$(date +%s)"
            sed -i 's/^Name=w\*$/Name=wlan* wlp*/' "$net_file"
            log "systemd-networkd: изменено правило в $net_file"
            fixed=1
        fi
    done

    if [[ $fixed -eq 1 ]]; then
        log "systemd-networkd: перезапускаем сервис"
        systemctl restart systemd-networkd >/dev/null 2>&1
        sleep 3

        if systemctl is-active --quiet netbird; then
            log "systemd-networkd: перезапускаем NetBird"
            systemctl stop netbird >/dev/null 2>&1
            sleep 2
            ip link delete wt0 2>/dev/null
            systemctl start netbird >/dev/null 2>&1
            sleep 5
        fi

        log "systemd-networkd: исправление завершено"
    else
        log "systemd-networkd: проблем не обнаружено"
    fi
}

########################################
### NETBIRD SYSTEMD AUTO-RECOVERY
########################################
NETBIRD_UNIT_ETC="/etc/systemd/system/netbird.service"
NETBIRD_UNIT_LIB="/lib/systemd/system/netbird.service"

get_active_netbird_unit_path() {
    systemctl show -p FragmentPath netbird 2>/dev/null | cut -d= -f2
}

iptables_works() {
    local chain="NETBIRD-WATCHDOG-TEST"

    if ! /usr/sbin/iptables -t filter -N "$chain" --wait 2>/dev/null; then
        return 1
    fi

    /usr/sbin/iptables -t filter -F "$chain" --wait 2>/dev/null
    /usr/sbin/iptables -t filter -X "$chain" --wait 2>/dev/null

    return 0
}

# Удаляет цепочки NetBird из iptables. Сначала убирает правила,
# которые на них ссылаются (INPUT/FORWARD), потом сами цепочки.
# Без этого NetBird падает с "Chain already exists" при рестарте.
clean_netbird_iptables() {
    # 1. Убираем ссылки из INPUT и FORWARD
    /usr/sbin/iptables -D INPUT   -i wt0 -j NETBIRD-ACL-INPUT  2>/dev/null
    /usr/sbin/iptables -D FORWARD -i wt0 -j NETBIRD-RT-FWD-IN  2>/dev/null
    /usr/sbin/iptables -D FORWARD -o wt0 -j NETBIRD-RT-FWD-OUT 2>/dev/null

    # 2. Удаляем сами цепочки во всех трёх таблицах
    for tbl in filter nat mangle; do
        /usr/sbin/iptables -t "$tbl" -S 2>/dev/null | \
            grep '^-N NETBIRD' | awk '{print $2}' | \
            while read -r chain; do
                /usr/sbin/iptables -t "$tbl" -F "$chain" 2>/dev/null
                /usr/sbin/iptables -t "$tbl" -X "$chain" 2>/dev/null
            done
    done
}

# Пытается починить iptables, переключая на legacy-бэкенд.
# Возвращает 0, если iptables работает (или уже работал), 1 если не удалось.
ensure_iptables_legacy() {
    if iptables_works; then
        return 0
    fi

    log "iptables не работает — пробуем переключить на legacy"

    if [ ! -x /usr/sbin/iptables-legacy ]; then
        log "Пакет iptables-legacy не найден — устанавливаем"
        apt-get update -qq >/dev/null 2>&1
        if ! DEBIAN_FRONTEND=noninteractive apt-get install -y -qq iptables-legacy >/dev/null 2>&1; then
            log "❌ Не удалось установить iptables-legacy"
            return 1
        fi
    fi

    update-alternatives --set iptables  /usr/sbin/iptables-legacy  >/dev/null 2>&1
    update-alternatives --set ip6tables /usr/sbin/ip6tables-legacy >/dev/null 2>&1

    if iptables_works; then
        log "✔ iptables-legacy активирован — iptables работает"
        return 0
    else
        log "❌ Переключение на iptables-legacy не помогло — проблема в ядре"
        return 1
    fi
}

check_and_fix_netbird_unit() {
    NETBIRD_BIN_OK=0
    local active exp_hash cur_hash NETBIRD_BIN file_output version_output
    NETBIRD_BIN=$(which netbird 2>/dev/null)

    if [ -z "$NETBIRD_BIN" ]; then
        log "❌ netbird binary not found in PATH"
        return
    fi

    if [ ! -f "$NETBIRD_BIN" ]; then
        log "❌ netbird binary at $NETBIRD_BIN does not exist (file check failed)"
        return
    fi

    if [ ! -x "$NETBIRD_BIN" ]; then
        log "❌ netbird binary at $NETBIRD_BIN is not executable"
        return
    fi

    file_output=$(file "$NETBIRD_BIN" 2>/dev/null)
    if ! echo "$file_output" | grep -q "ELF.*executable"; then
        log "❌ netbird binary at $NETBIRD_BIN is not a valid executable (file output: $file_output)"
        return
    fi

    version_output=$("$NETBIRD_BIN" version 2>&1)
    if [ $? -ne 0 ]; then
        log "❌ Failed to run 'netbird version' (output: $version_output)"
        return
    fi

    NETBIRD_BIN_OK=1
    if [ "$NETBIRD_BIN" != "$NETBIRD_EXPECTED_PATH" ]; then
        log "❌ netbird binary not found at $NETBIRD_EXPECTED_PATH"
        log "✔ found at $NETBIRD_BIN"
    else
        log "✔ netbird binary OK at $NETBIRD_BIN (version: $version_output)"
    fi

    # Сначала пробуем починить iptables (переключение на legacy)
    ensure_iptables_legacy

    # Определяем режим: kernel, если iptables работает; иначе userspace
    local netstack_env=""
    if iptables_works; then
        log "iptables работает — kernel-режим WireGuard (SSH через системный sshd + встроенный SSH NetBird)"
    else
        log "iptables не работает — userspace-режим (NB_USE_NETSTACK_MODE=true)"
        netstack_env=$'\n'"Environment=NB_USE_NETSTACK_MODE=true"
    fi

    read -r -d '' NETBIRD_UNIT_EXPECTED <<EOF_UNIT
[Unit]
Description=NetBird mesh network client
After=network.target
[Service]
Type=simple${netstack_env}
ExecStart=$NETBIRD_BIN service run --log-level info --daemon-addr unix:///var/run/netbird.sock --log-file /var/log/netbird.log
ExecStartPost=-/bin/sh -c 'sleep 5; $NETBIRD_BIN up --allow-server-ssh >/dev/null 2>&1'
Restart=on-failure
RestartSec=5
StandardOutput=journal
StandardError=journal
[Install]
WantedBy=multi-user.target
EOF_UNIT

    active=$(get_active_netbird_unit_path)
    if [[ "$active" == "$NETBIRD_UNIT_LIB" ]]; then
        log "Обнаружен пакетный unit ($NETBIRD_UNIT_LIB) — удаляем"
        systemctl stop netbird >/dev/null 2>&1
        rm -f "$NETBIRD_UNIT_LIB"
    fi

    if [[ -f "$NETBIRD_UNIT_ETC" ]]; then
        cur_hash=$(sha256sum "$NETBIRD_UNIT_ETC" | awk '{print $1}')
        exp_hash=$(echo "$NETBIRD_UNIT_EXPECTED" | sha256sum | awk '{print $1}')
        [[ "$cur_hash" == "$exp_hash" ]] && return
        log "netbird.service отличается от эталона — обновляем"
    else
        log "netbird.service отсутствует — создаем"
    fi

    echo "$NETBIRD_UNIT_EXPECTED" > "$NETBIRD_UNIT_ETC"
    chmod 644 "$NETBIRD_UNIT_ETC"
    systemctl daemon-reload
    systemctl enable netbird >/dev/null 2>&1

    # Останавливаем NetBird и чистим старые цепочки, иначе
    # при рестарте он упадёт с "Chain already exists"
    systemctl stop netbird >/dev/null 2>&1
    sleep 2
    clean_netbird_iptables
    ip link delete wt0 2>/dev/null

    systemctl start netbird >/dev/null 2>&1
    log "systemd unit NetBird восстановлен и сервис перезапущен"
}

########################################
### NETBIRD CHECKS
########################################
is_netbird_running() { pgrep -x netbird >/dev/null 2>&1; return $?; }

is_netbird_has_ip() {
    if ip -4 addr show wt0 2>/dev/null | grep -q "inet "; then
        return 0
    fi
    netbird status 2>/dev/null | grep -qE "NetBird IP: [0-9]+\." && return 0
    return 1
}

is_management_ok() { netbird status 2>/dev/null | grep -q "Management: Connected"; return $?; }

perform_netbird_checks() {
    for i in $(seq 1 $RETRY_COUNT); do
        local running=0 ip=0 mgmt=0
        is_netbird_running && running=1
        is_netbird_has_ip && ip=1
        is_management_ok && mgmt=1
        log "NetBird проверка #$i: running=$running ip=$ip mgmt=$mgmt → $(if [[ $running -eq 1 && $ip -eq 1 && $mgmt -eq 1 ]]; then echo 'OK'; else echo 'ошибка, повтор через 10 сек'; fi)"
        [[ $running -eq 1 && $ip -eq 1 && $mgmt -eq 1 ]] && return 0
        sleep $RETRY_INTERVAL
    done
    return 1
}

has_binary_spawn_error() {
    journalctl -u netbird --since="-5 minutes" 2>/dev/null | grep -qE "No such file or directory|Failed at step STDOUT spawning"
    return $?
}

restart_netbird() {
    if [[ $NETBIRD_BIN_OK -eq 0 ]]; then
        log "Пропускаем рестарт: проблема с бинарником NetBird (см. предыдущие логи)"
        return
    fi

    local running=0
    is_netbird_running && running=1
    if [[ $running -eq 1 ]]; then
        log "Процесс NetBird running=1 — пропускаем проверку на ошибки спавна (предполагаем, что бинарник OK)"
    else
        if has_binary_spawn_error; then
            log "Пропускаем рестарт: обнаружены свежие ошибки спавна бинарника в journalctl (No such file or directory, за последние 5 мин)"
            return
        fi
    fi

    local now delta
    now=$(date +%s)
    delta=$((now - last_restart_time_netbird))
    (( delta < MIN_RESTART_INTERVAL )) && return
    last_restart_time_netbird=$now
    log "NetBird не в порядке → рестарт"
    mkdir -p /var/log/netbird
    touch /var/log/netbird/netbird.out /var/log/netbird/netbird.err /var/log/netbird/client.log
    log "Директория /var/log/netbird и файлы логов созданы/проверены"

    systemctl stop netbird >/dev/null 2>&1
    sleep 2
    clean_netbird_iptables
    ip link delete wt0 2>/dev/null
    systemctl start netbird >/dev/null 2>&1
    log "NetBird перезапущен"
}

########################################
### MAIN LOOP
########################################
ensure_required_packages
log "Watchdog запущен"
while true; do
    if [[ $ENABLE_SSH_WATCHDOG -eq 1 ]]; then
        if check_ssh; then
            log "SSH OK"
        else
            fix_ssh
        fi
    fi
    if [[ $ENABLE_NETBIRD_WATCHDOG -eq 1 ]]; then
        check_and_fix_systemd_networkd

        check_and_fix_netbird_unit
        if perform_netbird_checks; then
            log "NetBird OK"
        else
            restart_netbird
        fi
    fi
    sleep $CHECK_INTERVAL
done
