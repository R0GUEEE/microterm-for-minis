# SPDX-License-Identifier: Apache-2.0
# The machine's own image: minis-agent and the folders it is started with. The
# system is a root file system the user's phone downloads (agent/system.go).
FROM alpine:3.25 AS folders
RUN mkdir -p /m/bin /m/dev /m/etc /m/proc /m/root /m/run /m/sbin /m/sys /m/tmp /m/usr/local/bin /m/var/minis && chmod 1777 /m/tmp && chmod 700 /m/root
COPY minis-agent /m/usr/local/bin/minis-agent
RUN chmod 755 /m/usr/local/bin/minis-agent && ln -s minis-agent /m/usr/local/bin/minis-phone && printf 'root:x:0:0:root:/root:/bin/sh\n' > /m/etc/passwd
FROM scratch
COPY --from=folders /m/ /
WORKDIR /root
ENTRYPOINT ["/usr/local/bin/minis-agent"]
