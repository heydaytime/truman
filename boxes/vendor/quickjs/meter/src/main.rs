//! Adds fuel to a WebAssembly module, in a global the host owns. Every function
//! entry and loop turn spends one, and so does every 32 bytes a bulk copy or
//! fill moves. The module traps when the fuel runs out.
use std::{convert::Infallible, env, fs};
use wasm_encoder::{
    BlockType, CodeSection, ConstExpr, ExportKind, ExportSection, Function, FunctionSection,
    GlobalSection, GlobalType, Instruction, MemorySection, MemoryType, Module, TypeSection,
    ValType,
    reencode::{self, Reencode},
};
use wasmparser::{FunctionBody, Operator, Parser, Payload, TypeRef};

struct Meter {
    fuel: u32,
    /// The added function that takes a byte count, spends for it and returns it.
    bulk: u32,
    bulk_type: u32,
    /// Lowers the declared memory maximum, which memory.grow cannot cross.
    max_pages: Option<u64>,
}
fn tick(function: &mut Function, fuel: u32) {
    function.instruction(&Instruction::GlobalGet(fuel));
    function.instruction(&Instruction::I32Const(1));
    spend(function, fuel);
}
/// Subtracts the amount on the stack from the fuel below it, and traps when that runs out.
fn spend(function: &mut Function, fuel: u32) {
    for instruction in [
        Instruction::I32Sub,
        Instruction::GlobalSet(fuel),
        Instruction::GlobalGet(fuel),
        Instruction::I32Const(0),
        Instruction::I32LtS,
        Instruction::If(BlockType::Empty),
        Instruction::Unreachable,
        Instruction::End,
    ] {
        function.instruction(&instruction);
    }
}
impl Reencode for Meter {
    type Error = Infallible;
    fn parse_type_section(
        &mut self,
        types: &mut TypeSection,
        section: wasmparser::TypeSectionReader<'_>,
    ) -> Result<(), reencode::Error<Self::Error>> {
        reencode::utils::parse_type_section(self, types, section)?;
        types.ty().function([ValType::I32], [ValType::I32]);
        Ok(())
    }
    fn parse_function_section(
        &mut self,
        functions: &mut FunctionSection,
        section: wasmparser::FunctionSectionReader<'_>,
    ) -> Result<(), reencode::Error<Self::Error>> {
        reencode::utils::parse_function_section(self, functions, section)?;
        functions.function(self.bulk_type);
        Ok(())
    }
    fn parse_code_section(
        &mut self,
        code: &mut CodeSection,
        section: wasmparser::CodeSectionReader<'_>,
    ) -> Result<(), reencode::Error<Self::Error>> {
        reencode::utils::parse_code_section(self, code, section)?;
        let mut bulk = Function::new([]);
        bulk.instruction(&Instruction::GlobalGet(self.fuel));
        bulk.instruction(&Instruction::LocalGet(0));
        bulk.instruction(&Instruction::I32Const(5));
        bulk.instruction(&Instruction::I32ShrU);
        spend(&mut bulk, self.fuel);
        bulk.instruction(&Instruction::LocalGet(0));
        bulk.instruction(&Instruction::End);
        code.function(&bulk);
        Ok(())
    }
    fn parse_global_section(
        &mut self,
        globals: &mut GlobalSection,
        section: wasmparser::GlobalSectionReader<'_>,
    ) -> Result<(), reencode::Error<Self::Error>> {
        reencode::utils::parse_global_section(self, globals, section)?;
        globals.global(
            GlobalType {
                val_type: ValType::I32,
                mutable: true,
                shared: false,
            },
            // The binding runs Wasm while initializing/restoring the VM, before
            // the host can set its per-invocation budget.
            &ConstExpr::i32_const(i32::MAX),
        );
        Ok(())
    }
    fn parse_memory_section(
        &mut self,
        memories: &mut MemorySection,
        section: wasmparser::MemorySectionReader<'_>,
    ) -> Result<(), reencode::Error<Self::Error>> {
        for memory in section {
            let memory = self.memory_type(memory?)?;
            let maximum = self.max_pages.or(memory.maximum);
            assert!(maximum.is_none_or(|pages| pages >= memory.minimum));
            memories.memory(MemoryType { maximum, ..memory });
        }
        Ok(())
    }
    fn parse_export_section(
        &mut self,
        exports: &mut ExportSection,
        section: wasmparser::ExportSectionReader<'_>,
    ) -> Result<(), reencode::Error<Self::Error>> {
        reencode::utils::parse_export_section(self, exports, section)?;
        exports.export("fuel", ExportKind::Global, self.fuel);
        Ok(())
    }
    fn parse_function_body(
        &mut self,
        code: &mut CodeSection,
        body: FunctionBody<'_>,
    ) -> Result<(), reencode::Error<Self::Error>> {
        let mut function = self.new_function_with_parsed_locals(&body)?;
        tick(&mut function, self.fuel);
        let mut operators = body.get_operators_reader()?;
        while !operators.eof() {
            let operator = operators.read()?;
            let is_loop = matches!(operator, Operator::Loop { .. });
            if matches!(
                operator,
                Operator::MemoryCopy { .. }
                    | Operator::MemoryFill { .. }
                    | Operator::MemoryInit { .. }
            ) {
                function.instruction(&Instruction::Call(self.bulk));
            }
            function.instruction(&self.instruction(operator)?);
            if is_loop {
                tick(&mut function, self.fuel);
            }
        }
        code.function(&function);
        Ok(())
    }
}
fn main() {
    let args: Vec<_> = env::args().collect();
    assert!(
        matches!(args.len(), 3 | 4),
        "meter <input.wasm> <output.wasm> [max memory bytes]"
    );
    let max_pages = args
        .get(3)
        .map(|bytes| bytes.parse::<u64>().unwrap() / 65536);
    let bytes = fs::read(&args[1]).unwrap();
    let (mut imported, mut globals, mut functions, mut types) = (0, None, 0, 0);
    for payload in Parser::new(0).parse_all(&bytes) {
        match payload.unwrap() {
            Payload::ImportSection(section) => {
                for import in section {
                    match import.unwrap().ty {
                        TypeRef::Global(_) => imported += 1,
                        TypeRef::Func(_) => functions += 1,
                        _ => {}
                    }
                }
            }
            Payload::TypeSection(section) => {
                types = section
                    .into_iter()
                    .map(|group| group.unwrap().types().len() as u32)
                    .sum();
            }
            Payload::FunctionSection(section) => functions += section.count(),
            Payload::GlobalSection(section) => globals = Some(section.count()),
            _ => {}
        }
    }
    let mut meter = Meter {
        fuel: imported + globals.expect("engine globals"),
        bulk: functions,
        bulk_type: types,
        max_pages,
    };
    let mut module = Module::new();
    meter
        .parse_core_module(&mut module, Parser::new(0), &bytes)
        .unwrap();
    let output = module.finish();
    wasmparser::Validator::new().validate_all(&output).unwrap();
    fs::write(&args[2], output).unwrap();
}
