module VSCodeWasm

using Base64: base64encode

const REQUESTS = "/tmp/vscode-wasm"
const MAX_INLINE = 200

function emit(id::Int, status::AbstractString, inline::AbstractString, all::AbstractString, frames::AbstractString)
    io = IOBuffer()
    print(io, "\e]5158;", id, ';', status, ';', base64encode(inline), ';', base64encode(all), ';', base64encode(frames), '\a')
    write(stdout, take!(io))
    flush(stdout)
    return nothing
end

function resolve_module(name::AbstractString)
    m = Main
    for part in split(name, '.')
        (part == "Main" && m === Main) && continue
        m = getfield(m, Symbol(part))
    end
    return m::Module
end

function user_frames(bt)
    lines = String[]
    for frame in stacktrace(bt)
        frame.from_c && continue
        parentmodule(frame) === VSCodeWasm && break
        push!(lines, string(frame.file, '\t', frame.line, '\t', frame.func))
        length(lines) >= 50 && break
    end
    return join(lines, '\n')
end

function inline_repr(value)
    text = sprint(show, value; context = (:limit => true, :compact => true))
    return length(text) > MAX_INLINE ? first(text, MAX_INLINE) * "…" : text
end

full_repr(value) = sprint(show, MIME"text/plain"(), value; context = :limit => true)

function evaluate(mod::Module, code::String, filename::String, line::Int, softscope::Bool)
    source = "\n"^max(line, 0) * code
    repl = Base.REPL_MODULE_REF[]
    eval_code() = if softscope && repl !== Base && isdefined(repl, :softscope)
        Base.invokelatest(include_string, repl.softscope, mod, source, filename)
    else
        Base.invokelatest(include_string, mod, source, filename)
    end
    isabspath(filename) || return eval_code()
    return task_local_storage(eval_code, :SOURCE_PATH, filename)
end

function ends_with_semicolon(code::String)
    repl = Base.REPL_MODULE_REF[]
    return repl !== Base && isdefined(repl, :ends_with_semicolon) && repl.ends_with_semicolon(code)
end

function run(id::Int, mod::String, filename::String, line::Int, show_code::Bool, show_result::Bool, show_error::Bool, softscope::Bool)
    try
        path = joinpath(REQUESTS, string(id, ".jl"))
        code = read(path, String)
        rm(path; force = true)
        if show_code
            printstyled(rstrip(code), '\n'; color = :light_black)
        else
            print("\r\e[2K")
        end
        try
            value = evaluate(resolve_module(mod), code, filename, line, softscope)
            if show_result && value !== nothing && !ends_with_semicolon(code)
                Base.invokelatest(display, value)
            end
            emit(id, "ok", inline_repr(value), full_repr(value), "")
        catch caught
            bt = catch_backtrace()
            err = caught isa LoadError ? caught.error : caught
            if show_error
                Base.invokelatest(Base.display_error, stderr, err, bt)
            end
            emit(id, "error", sprint(showerror, err), sprint(showerror, err, bt), user_frames(bt))
        end
    catch failure
        emit(id, "error", "the evaluation helper failed: $(typeof(failure))", "", "")
    end
    return nothing
end

let root = get(ENV, "VSCODE_WASM_CWD", "")
    if !isempty(root)
        mkpath(root)
        cd(root)
    end
end

end
