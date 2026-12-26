// Each lane scans an increasing sequence of row IDs, so earlier ties win.
// Keep the k best in registers. Return only these candidates for the CPU merge.
__kernel void top_i8(__global const char *rows,
                     __global const char *queries,
                     __global int2 *hits, const uint n) {
    const uint lane = get_global_id(0);
    const uint stride = get_global_size(0);
    const uint query = get_global_id(1);
    int2 best[TOP_K];
    for (int i = 0; i < TOP_K; ++i) best[i] = (int2)(-1, INT_MIN);
    for (uint row = lane; row < n; row += stride) {
        int16 sums = (int16)0;
        for (int i = 0; i < DIM / 16; ++i) {
            int16 a = convert_int16(vload16(i, rows + row * DIM));
            int16 b = convert_int16(vload16(i, queries + query * DIM));
            sums += a * b;
        }
        int8 x = sums.lo + sums.hi;
        int4 y = x.lo + x.hi;
        int2 z = y.lo + y.hi;
        const int score = z.x + z.y;
        if (score <= best[TOP_K - 1].y) continue;
        int2 carry = (int2)(row, score);
        for (int j = 0; j < TOP_K; ++j) {
            const int2 previous = best[j];
            if (carry.y > previous.y || (carry.y == previous.y && carry.x < previous.x)) {
                best[j] = carry;
                carry = previous;
            }
        }
    }
    for (int i = 0; i < TOP_K; ++i) hits[(query * stride + lane) * TOP_K + i] = best[i];
}
