(module
  (memory (export "memory") 17)
  (func (export "truman_alloc") (param i32) (result i32)
    (i32.const 16))
  (func (export "truman_run") (param $ptr i32) (param $len i32) (result i64)
    ;; Trap on reused memory, then return the input buffer as the envelope.
    (if (i32.load (i32.const 0)) (then unreachable))
    (i32.store (i32.const 0) (i32.const 1))
    (i64.or (i64.extend_i32_u (local.get $ptr))
            (i64.shl (i64.extend_i32_u (local.get $len)) (i64.const 32)))))
