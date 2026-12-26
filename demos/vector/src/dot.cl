// The host dispatches exactly (row count, query count) work items.
__kernel void dot_i8(__global const char *rows,
                     __global const char *queries,
                     __global int *scores) {
    const size_t row = get_global_id(0);
    const size_t query = get_global_id(1);
    int16 sums = (int16)0;
    for (size_t i = 0; i < DIM / 16; ++i) {
        int16 a = convert_int16(vload16(i, rows + row * DIM));
        int16 b = convert_int16(vload16(i, queries + query * DIM));
        sums += a * b;
    }
    int8 x = sums.lo + sums.hi;
    int4 y = x.lo + x.hi;
    int2 z = y.lo + y.hi;
    scores[query * get_global_size(0) + row] = z.x + z.y;
}
