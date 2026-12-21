#!/usr/bin/env bash
# Endurecimiento del VPS (18.3), una sola vez y como root, en un Ubuntu 24.04 recién creado:
#   DEPLOY_USER=ned SSH_KEY="ssh-ed25519 AAAA..." bash harden.sh
# Usuario sin contraseña con clave SSH, SSH sin root ni contraseñas, firewall (solo 22, 80 y 443), fail2ban,
# actualizaciones de seguridad automáticas y Docker.
set -euo pipefail
U="${DEPLOY_USER:?Falta DEPLOY_USER}"
KEY="${SSH_KEY:?Falta SSH_KEY (clave pública)}"

apt-get update && apt-get -y upgrade
apt-get install -y ufw fail2ban unattended-upgrades ca-certificates curl

id "$U" >/dev/null 2>&1 || adduser --disabled-password --gecos '' "$U"
install -d -m 700 -o "$U" -g "$U" "/home/$U/.ssh"
grep -qxF "$KEY" "/home/$U/.ssh/authorized_keys" 2>/dev/null || echo "$KEY" >> "/home/$U/.ssh/authorized_keys"
chown "$U:$U" "/home/$U/.ssh/authorized_keys" && chmod 600 "/home/$U/.ssh/authorized_keys"

cat > /etc/ssh/sshd_config.d/10-ned.conf <<'CONF'
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
MaxAuthTries 3
CONF
systemctl reload ssh

ufw default deny incoming && ufw default allow outgoing
ufw allow OpenSSH && ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 443/udp
ufw --force enable

printf '[sshd]\nenabled = true\nmaxretry = 5\nbantime = 1h\n' > /etc/fail2ban/jail.d/ned.conf
systemctl enable --now fail2ban
dpkg-reconfigure -f noninteractive unattended-upgrades

if ! command -v docker >/dev/null; then curl -fsSL https://get.docker.com | sh; fi
usermod -aG docker "$U"
install -d -o "$U" -g "$U" /opt/ned /opt/ned-homologacion
echo "✓ Listo. Entrá como $U y seguí docs/puesta-en-produccion.md"
