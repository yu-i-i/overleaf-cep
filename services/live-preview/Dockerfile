# The preview image is the instance's compile image plus TeXpresso, so the
# preview sees exactly the packages that normal compiles see. Build with
#   --build-arg TEXLIVE_IMAGE=<the instance's TEX_LIVE_DOCKER_IMAGE>
# and rebuild whenever the compile image changes. The base must be Debian or
# Ubuntu based (apt is used for the build dependencies).
ARG TEXLIVE_IMAGE=docker.io/texlive/texlive:latest-full

# Both stages use the same base so the libraries match what runs later.
FROM ${TEXLIVE_IMAGE} AS build
ARG DEBIAN_FRONTEND=noninteractive
RUN command -v apt-get >/dev/null || { echo "TEXLIVE_IMAGE must be Debian or Ubuntu based (apt-get not found)" >&2; exit 1; }
# Record the libraries the base already provides, before adding build deps.
RUN ldconfig -p | awk '/=>/ {print $1}' | sort -u > /base-sonames
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git build-essential pkg-config libsdl2-dev libmupdf-dev \
    libmujs-dev libfreetype-dev libgumbo-dev libjbig2dec0-dev libjpeg-dev \
    libopenjp2-7-dev libfontconfig-dev libharfbuzz-dev libgraphite2-dev \
    libicu-dev libpng-dev libleptonica-dev libtesseract-dev libssl-dev cargo \
    patchelf \
    && rm -rf /var/lib/apt/lists/*
ARG TEXPRESSO_REV=89c61f4074790e39cb87fb31d236a6e568b9b83d
RUN git clone https://github.com/DominikPeters/texpresso.git /src && \
    git -C /src checkout --detach "$TEXPRESSO_REV" && make -C /src -j2 all
# Gather the shared libraries the base lacks into one directory that only the
# texpresso binaries search (rpath), so latexmk and TeX Live tools in the same
# image are not affected by them. Libraries are installed from the same base,
# so anything the base already has is left to the base. On Debian testing
# libsdl2 is a shim that dlopens libSDL3, which ldd cannot see, so add it.
RUN set -e; mkdir -p /out/bin /out/lib; \
    cp /src/build/texpresso /src/build/texpresso-xetex /out/bin/; \
    sdl3="$(ldconfig -p | awk '/libSDL3\.so\.0 / {print $NF; exit}')"; \
    { for b in /out/bin/* $sdl3; do \
        ldd "$b" | awk '/=> \// {print $1, $3}'; \
      done; [ -z "$sdl3" ] || echo "libSDL3.so.0 $sdl3"; } | sort -u | while read -r so path; do \
      grep -qx "$so" /base-sonames || cp -L "$path" "/out/lib/$so"; \
    done; \
    for l in /out/lib/*; do [ -e "$l" ] && patchelf --set-rpath '$ORIGIN' "$l"; done; \
    for b in /out/bin/*; do patchelf --force-rpath --set-rpath /opt/texpresso/lib "$b"; done; \
    mkdir -p /out/fonts && cp -a /etc/fonts/. /out/fonts/; \
    ls /out/lib

FROM ${TEXLIVE_IMAGE}
RUN if getent passwd 10001 >/dev/null || getent group 10001 >/dev/null; then \
      echo "uid/gid 10001 is already used in the base image" >&2; exit 1; fi; \
    useradd --create-home --uid 10001 preview
COPY --from=build /out/bin/ /usr/local/bin/
COPY --from=build /out/lib/ /opt/texpresso/lib/
COPY --from=build /out/fonts/ /opt/texpresso/fonts-etc/
# Some bases ship no fontconfig data; fall back to the build stage's copy.
RUN [ -f /etc/fonts/fonts.conf ] || { mkdir -p /etc/fonts && cp -a /opt/texpresso/fonts-etc/. /etc/fonts/; }; \
    rm -rf /opt/texpresso/fonts-etc
RUN /usr/local/bin/texpresso -capabilities | grep -q '"previewProtocol"'
# Let fontconfig (fontspec, TeXpresso) see the fonts shipped inside TeX Live.
# The tree location differs between distro and TUG installs, so ask kpathsea.
RUN d="$(kpsewhich -var-value TEXMFDIST)" && test -d "$d" && printf '%s\n' '<?xml version="1.0"?>' \
      '<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">' \
      '<fontconfig>' \
      "  <dir>$d/fonts/opentype</dir>" \
      "  <dir>$d/fonts/truetype</dir>" \
      '</fontconfig>' > /etc/fonts/conf.d/09-texlive-fonts.conf
# Pre-warm TeXpresso's cache (xelatex format + fontconfig cache) into a fixed
# read-only directory so engines start warm without a writable cache. Must run
# after the fontconfig conf above and as the runtime uid.
RUN install -d -o 10001 -g 10001 /opt/texpresso-cache /tmp/warm
USER 10001:10001
# Ready when the engine reports its first page. The first run can take several
# minutes on a full TeX Live because fontconfig indexes the TeX Live fonts.
RUN printf '\\documentclass{article}\n\\begin{document}\nwarm\n\\end{document}\n' > /tmp/warm/main.tex && \
    export HOME=/tmp XDG_CACHE_HOME=/opt/texpresso-cache && \
    mkfifo /tmp/warm/in && \
    ( texpresso -headless -json -stream -texlive /tmp/warm/main.tex </tmp/warm/in >/tmp/warm/out 2>/tmp/warm/err & echo $! > /tmp/warm/pid ) && \
    exec 3>/tmp/warm/in && echo '["resume"]' >&3 && \
    for i in $(seq 1 1800); do grep -Eq '"preview-state",[0-9]+,[0-9]+,[1-9]' /tmp/warm/out 2>/dev/null && break; sleep 1; done && \
    ready=0; grep -Eq '"preview-state",[0-9]+,[0-9]+,[1-9]' /tmp/warm/out 2>/dev/null && ready=1; \
    kill "$(cat /tmp/warm/pid)" 2>/dev/null; exec 3>&-; sleep 1; \
    [ "$ready" = 1 ] || { echo "TeXpresso preview never became ready; tail of /tmp/warm/err:" >&2; tail -n 50 /tmp/warm/err >&2; exit 1; }; \
    ls /opt/texpresso-cache/texpresso/format/*.fmt /opt/texpresso-cache/texpresso/format/*.deps \
       /opt/texpresso-cache/fontconfig/*.cache-9 && rm -rf /tmp/warm && \
    chmod -R a+rX,a-w /opt/texpresso-cache
WORKDIR /tmp
ENV HOME=/tmp
ENV XDG_CACHE_HOME=/opt/texpresso-cache
# No ENTRYPOINT: the preview manager passes the texpresso entrypoint and
# arguments explicitly.
CMD ["/bin/bash"]
