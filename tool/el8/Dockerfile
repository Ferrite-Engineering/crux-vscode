# The toolchain tool/build-wavecrux-cli-el8.sh builds the WaveCrux CLI in: a
# Rocky Linux 8 (glibc 2.28), so the backend in the linux-x64 VSIX starts on
# RHEL, Rocky and AlmaLinux 8 and on everything newer. VS Code installs that
# VSIX on whatever host a Remote SSH window connects to.
#
# `dart build cli` compiles the native build hooks of every package in the
# app's resolution, the window library's among them, although the CLI loads
# none of it: hence the GTK and X11 headers, clang and CMake. EL8's clang
# compiles against a gcc-toolset, whose newer C++ symbols are linked
# statically, so the floor does not move.
#
# Only the toolchain lives in the image. Flutter, the pub cache, Rust and the
# checkout are mounted from the host at their own paths.
FROM rockylinux:8

RUN set -eux; \
    dnf -y --setopt=retries=5 --setopt=timeout=60 install dnf-plugins-core; \
    dnf config-manager --set-enabled powertools; \
    dnf -y --setopt=retries=5 --setopt=timeout=60 install \
      binutils clang cmake curl file findutils gcc gcc-c++ git gtk3-devel \
      libX11-devel libXi-devel libglvnd-devel libsecret-devel libuuid-devel \
      make mesa-libEGL-devel mesa-libGL-devel ninja-build pkgconf-pkg-config \
      tar unzip which xz; \
    dnf clean all
