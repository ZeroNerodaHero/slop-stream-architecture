FROM alpine:3.20
RUN apk add --no-cache bash wireguard-tools iproute2 iptables util-linux-misc coreutils openssh-server openssh-client python3 curl iputils sudo
RUN ssh-keygen -A && sed -i 's/^#\?PermitRootLogin.*/PermitRootLogin prohibit-password/' /etc/ssh/sshd_config && passwd -d root >/dev/null
