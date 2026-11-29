#include <stddef.h>
#include <stdint.h>
#include <scsi/sg.h>

#if UINTPTR_MAX == UINT64_MAX
#define PTR_SIZE 8
#elif UINTPTR_MAX == UINT32_MAX
#define PTR_SIZE 4
#else
#error "Unsupported pointer width"
#endif

#define CHECK_OFFSET(field, offset) \
    _Static_assert(offsetof(sg_io_hdr_t, field) == (offset), "sg_io_hdr_t." #field " offset changed")

_Static_assert(sizeof(sg_io_hdr_t) == 40 + 6 * PTR_SIZE, "sg_io_hdr_t size changed");
CHECK_OFFSET(interface_id, 0);
CHECK_OFFSET(dxfer_direction, 4);
CHECK_OFFSET(cmd_len, 8);
CHECK_OFFSET(mx_sb_len, 9);
CHECK_OFFSET(iovec_count, 10);
CHECK_OFFSET(dxfer_len, 12);
CHECK_OFFSET(dxferp, 16);
CHECK_OFFSET(cmdp, 16 + PTR_SIZE);
CHECK_OFFSET(sbp, 16 + 2 * PTR_SIZE);
CHECK_OFFSET(timeout, 16 + 3 * PTR_SIZE);
CHECK_OFFSET(flags, 20 + 3 * PTR_SIZE);
CHECK_OFFSET(pack_id, 24 + 3 * PTR_SIZE);
CHECK_OFFSET(usr_ptr, 24 + 4 * PTR_SIZE);
CHECK_OFFSET(status, 24 + 5 * PTR_SIZE);
CHECK_OFFSET(masked_status, 25 + 5 * PTR_SIZE);
CHECK_OFFSET(msg_status, 26 + 5 * PTR_SIZE);
CHECK_OFFSET(sb_len_wr, 27 + 5 * PTR_SIZE);
CHECK_OFFSET(host_status, 28 + 5 * PTR_SIZE);
CHECK_OFFSET(driver_status, 30 + 5 * PTR_SIZE);
CHECK_OFFSET(resid, 32 + 5 * PTR_SIZE);
CHECK_OFFSET(duration, 36 + 5 * PTR_SIZE);
CHECK_OFFSET(info, 40 + 5 * PTR_SIZE);

int main(void) {
    return 0;
}
