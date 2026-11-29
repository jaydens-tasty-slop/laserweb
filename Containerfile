FROM scratch

COPY --chmod=0555 bin/laserwebd /laserwebd

USER 65532:65532
ENTRYPOINT ["/laserwebd"]
