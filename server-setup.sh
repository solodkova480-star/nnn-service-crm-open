#!/bin/bash
# Первичная настройка сервера под NNN SERVICE.
#
# Запускается один раз на свежей Ubuntu 24.04, под root:
#
#   bash server-setup.sh
#
# Что делает: ставит Docker, добавляет подкачку (без неё сборка не влезает в
# четыре гигабайта), закрывает вход по паролю, поднимает фаервол и часовой
# пояс Алматы. После него остаётся заполнить .env и запустить docker compose.
#
# Скрипт безопасно запускать повторно: всё, что уже сделано, пропускается.

set -euo pipefail

say() { printf '\n\033[1;32m==> %s\033[0m\n' "$1"; }
warn() { printf '\033[1;33m    %s\033[0m\n' "$1"; }

if [ "$(id -u)" -ne 0 ]; then
  echo "Запускать от root: sudo bash server-setup.sh" >&2
  exit 1
fi

# ---------------------------------------------------------------- система
say "Обновляю систему"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get upgrade -y -qq
apt-get install -y -qq ca-certificates curl git ufw fail2ban unattended-upgrades

say "Ставлю часовой пояс Алматы"
# Смены механиков, записи клиентов и напоминания считаются по местному времени.
# На сервере по умолчанию UTC — расхождение в пять часов ломает расписание.
timedatectl set-timezone Asia/Almaty

# ---------------------------------------------------------------- подкачка
# Главная ловушка машины на четыре гигабайта: `next build` держит в памяти
# около двух с половиной, и рядом уже работают Postgres с Redis. Без подкачки
# сборка обрывается без объяснений — процесс убивает ядро по нехватке памяти.
# Четыре гигабайта подкачки на NVMe стоят копейки и снимают вопрос.
if swapon --show | grep -q '/swapfile'; then
  say "Подкачка уже есть — пропускаю"
else
  say "Добавляю 4 ГБ подкачки"
  fallocate -l 4G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile > /dev/null
  swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  # Подкачка нужна как страховка на время сборки, а не как повседневная память:
  # чем ниже swappiness, тем дольше система держит данные в оперативной.
  sysctl -q -w vm.swappiness=10
  grep -q '^vm.swappiness' /etc/sysctl.conf || echo 'vm.swappiness=10' >> /etc/sysctl.conf
fi

# ---------------------------------------------------------------- docker
if command -v docker > /dev/null 2>&1; then
  say "Docker уже стоит — пропускаю"
else
  say "Ставлю Docker"
  curl -fsSL https://get.docker.com | sh
fi

say "Включаю автозапуск Docker"
systemctl enable --now docker

# Журналы контейнеров без ограничения съедают диск за несколько месяцев.
if [ ! -f /etc/docker/daemon.json ]; then
  say "Ограничиваю размер журналов контейнеров"
  mkdir -p /etc/docker
  cat > /etc/docker/daemon.json <<'JSON'
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "3" }
}
JSON
  systemctl restart docker
fi

# ---------------------------------------------------------------- фаервол
# Облачный фаервол Hetzner настраивается в панели и работает до сервера — но
# он один, а правило на самой машине страхует от ошибки в панели.
say "Настраиваю фаервол"
ufw --force reset > /dev/null
ufw default deny incoming > /dev/null
ufw default allow outgoing > /dev/null
ufw allow 22/tcp comment 'SSH' > /dev/null
ufw allow 80/tcp comment 'HTTP — Caddy берёт сертификат' > /dev/null
ufw allow 443/tcp comment 'HTTPS' > /dev/null
ufw --force enable > /dev/null
ufw status numbered

# ---------------------------------------------------------------- вход
say "Закрываю вход по паролю"
# Ключ уже добавлен при создании сервера. Пароль оставлять нельзя: по порту 22
# круглосуточно стучатся переборщики, и слабый пароль подбирается за сутки.
if grep -qE '^\s*PasswordAuthentication\s+yes' /etc/ssh/sshd_config; then
  sed -i 's/^\s*PasswordAuthentication\s\+yes/PasswordAuthentication no/' /etc/ssh/sshd_config
else
  grep -q '^PasswordAuthentication' /etc/ssh/sshd_config || echo 'PasswordAuthentication no' >> /etc/ssh/sshd_config
fi
# Ubuntu 24.04 держит настройки входа ещё и в отдельной папке — она главнее.
if [ -d /etc/ssh/sshd_config.d ]; then
  echo 'PasswordAuthentication no' > /etc/ssh/sshd_config.d/99-nnn-no-password.conf
fi
systemctl restart ssh || systemctl restart sshd

say "Включаю защиту от перебора паролей"
systemctl enable --now fail2ban

say "Включаю автоматические обновления безопасности"
dpkg-reconfigure -f noninteractive unattended-upgrades > /dev/null 2>&1 || true

# ---------------------------------------------------------------- итог
say "Готово"
cat <<'NEXT'

Что дальше:

  1. git clone <репозиторий> /opt/nnn-crm && cd /opt/nnn-crm
  2. cp .env.example .env && nano .env   — заполнить домен и секреты
  3. docker compose up -d --build

Проверить состояние машины:

  free -h            # память и подкачка
  docker ps          # контейнеры
  ufw status         # открытые порты

NEXT
