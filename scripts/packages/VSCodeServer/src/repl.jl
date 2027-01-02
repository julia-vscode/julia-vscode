# Most of the code here is copied from the Juno codebase

using REPL
using REPL.LineEdit

const ENABLE_SHELL_INTEGRATION = Ref{Bool}(false)

isREPL() = isdefined(Base, :active_repl) &&
           isdefined(Base.active_repl, :interface) &&
           isdefined(Base.active_repl.interface, :modes) &&
           isdefined(Base.active_repl, :mistate) &&
           isdefined(Base.active_repl.mistate, :current_mode)

juliaprompt = "julia> "

current_prompt = juliaprompt

function get_main_mode(repl = Base.active_repl)
    mode = repl.interface.modes[1]
    mode isa LineEdit.Prompt || error("no julia repl mode found")
    mode
end

function hideprompt(f)
    isREPL() || return f()

    repl = Base.active_repl
    mistate = repl.mistate
    mode = mistate.current_mode

    buf = String(take!(copy(LineEdit.buffer(mistate))))

    # clear input buffer
    truncate(LineEdit.buffer(mistate), 0)
    LineEdit.refresh_multi_line(mistate)

    print(stdout, "\e[1K\r")
    r = f()

    flush(stdout)
    flush(stderr)
    sleep(0.05)

    # TODO Fix this
    # pos = @rpc cursorpos()
    pos = 1, 1
    pos[1] != 0 && println()

    # restore prompt
    if applicable(LineEdit.write_prompt, stdout, mode)
        LineEdit.write_prompt(stdout, mode)
    elseif applicable(LineEdit.write_prompt, stdout, mode, true)
        LineEdit.write_prompt(stdout, mode, true)
    elseif mode isa LineEdit.PrefixHistoryPrompt || :parent_prompt in fieldnames(typeof(mode))
        if applicable(LineEdit.write_prompt, stdout, mode.parent_prompt)
            LineEdit.write_prompt(stdout, mode.parent_prompt)
        elseif applicable(LineEdit.write_prompt, stdout, mode.parent_prompt, true)
            LineEdit.write_prompt(stdout, mode.parent_prompt, true)
        else
            printstyled(stdout, current_prompt, color = :green, bold = true)
        end
    else
        printstyled(stdout, current_prompt, color = :green, bold = true)
    end

    truncate(LineEdit.buffer(mistate), 0)

    # restore input buffer
    LineEdit.edit_insert(LineEdit.buffer(mistate), buf)
    LineEdit.refresh_multi_line(mistate)
    r
end

# Evaluated code runs while the REPL line editor reads the terminal at its prompt. On Julia
# 1.12 and later, the line editor reads a keystroke only while it holds `line_modify_lock`,
# so holding that lock keeps the input for the evaluated code.
#
# A task of its own holds the lock and keeps it after the evaluation until input is waiting.
# The line editor may be waiting for the lock for a keystroke the code already consumed;
# given the lock then, it would block on the terminal while holding it. An evaluation that
# starts meanwhile reuses the held lock.
#
# The held code runs with raw mode off, as code typed at the prompt does.
@static if VERSION >= v"1.12-"
    mutable struct ReplInputHold
        # The `line_modify_lock` of the line editor.
        lock::ReentrantLock
        # Guards the fields below.
        cond::Threads.Condition
        evaluating::Bool
        # Whether the task holds `lock` yet.
        held::Bool
        # Set to `nothing` once the task has decided to release `lock`.
        task::Union{Nothing,Task}
    end

    const REPL_INPUT_HOLD = Ref{Union{Nothing,ReplInputHold}}(nothing)

    repl_input_lock() = isREPL() ? repl_input_lock(Base.active_repl.mistate) : nothing

    # `line_modify_lock` is internal to the REPL. If a later Julia removes it or changes its
    # type, return `nothing`, so that the evaluation runs without the hold instead of failing.
    function repl_input_lock(mistate)
        isdefined(mistate, :line_modify_lock) || return nothing
        l = getfield(mistate, :line_modify_lock)
        return l isa ReentrantLock ? l : nothing
    end

    function hold_repl_input_task(hold::ReplInputHold, term)
        lock(hold.lock)
        try
            @lock hold.cond hold.held = true
            while true
                @lock hold.cond begin
                    while hold.evaluating
                        wait(hold.cond)
                    end
                end

                # Wait for input without consuming it, so that the line editor reads it.
                try
                    eof(term)
                catch
                end

                @lock hold.cond begin
                    if !hold.evaluating
                        hold.task = nothing
                        return nothing
                    end
                end
            end
        finally
            unlock(hold.lock)
        end
    end

    """
        hold_repl_input(f)

    Call `f` while the REPL line editor is kept from reading the terminal, so that the input
    reaches the code run by `f`, with raw mode off as for code typed at the prompt. Call
    `restore_repl_raw_mode` as soon as the code that reads the terminal is done.
    """
    function hold_repl_input(f)
        l = repl_input_lock()
        l === nothing && return f()
        return hold_repl_input(l, Base.active_repl.t) do
            set_repl_raw_mode(false)
            return f()
        end
    end

    """
        hold_repl_input(f, l::ReentrantLock, term)

    Call `f` while `l`, the lock a line editor takes to read a keystroke from `term`, is
    held by a task that keeps it until input from `term` is waiting after `f` returns.
    """
    function hold_repl_input(f, l::ReentrantLock, term)
        hold = REPL_INPUT_HOLD[]
        # Whether the task, kept from an earlier evaluation, still waits for the lock.
        waiting = false
        reused = hold !== nothing && hold.lock === l && @lock hold.cond begin
            # The task may have decided to release the lock already, or have failed.
            if hold.task === nothing || istaskdone(hold.task)
                false
            else
                waiting = !hold.held
                hold.evaluating = true
            end
        end
        if !reused
            hold = ReplInputHold(l, Threads.Condition(), true, false, nothing)
            hold.task = errormonitor(@async hold_repl_input_task(hold, term))
            REPL_INPUT_HOLD[] = hold
        end

        try
            # The line editor holds the lock while it handles a keystroke, which takes
            # milliseconds. If it holds the lock while blocked on the terminal instead, as
            # after Esc, it takes the next key whatever is done here, so `f` runs without
            # the hold, as it would without it. Evaluations that start while the task still
            # waits for the lock do not wait again.
            waiting || timedwait(() -> @lock(hold.cond, hold.held), 0.1; pollint = 0.005)
            return f()
        finally
            @lock hold.cond begin
                hold.evaluating = false
                notify(hold.cond)
            end
        end
    end
else
    # Older line editors read a keystroke without taking a lock first, so there is nothing
    # to hold.
    hold_repl_input(f) = f()
end

# The line editor sets the terminal to raw mode when it starts a prompt, and expects it to
# stay so until the prompt ends. Code evaluated meanwhile can turn raw mode off:
# `hold_repl_input` does, and so does a pager or a terminal menu when it is done. The line
# editor would then get its input a line at a time, echoed by the terminal.
#
# With raw mode off, Ctrl+D ends the input, and the terminal stays at its end until that is
# reset. The line editor resets it only when it starts a prompt, so at the prompt it would
# find the input ended and close the REPL.
restore_repl_raw_mode() = isREPL() ? restore_repl_raw_mode(Base.active_repl.t) : nothing

function restore_repl_raw_mode(term)
    set_repl_raw_mode(term, true)
    # After raw mode is set, Ctrl+D no longer ends the input, so the reset holds.
    try
        Base.reseteof(term)
    catch err
        @_debug "Could not reset the end of input of the REPL terminal" exception = (err, catch_backtrace())
    end
    return nothing
end

# As around code typed at the prompt, bracketed paste is on only in raw mode, so that text
# pasted into code that reads the terminal comes without the markers of the paste.
set_repl_raw_mode(raw::Bool) = isREPL() ? set_repl_raw_mode(Base.active_repl.t, raw) : nothing

function set_repl_raw_mode(term, raw::Bool)
    try
        T = REPL.Terminals
        if T.raw!(term, raw) && isdefined(T, :enable_bracketed_paste)
            raw ? T.enable_bracketed_paste(term) : T.disable_bracketed_paste(term)
        end
    catch err
        @_debug "Could not set the mode of the REPL terminal" exception = (err, catch_backtrace())
    end
    return nothing
end

si(f) = (args...) -> ENABLE_SHELL_INTEGRATION[] ? f(args...) : ""

function sanitize_shell_integration_string(cmd)
    outbuffer = IOBuffer()
    for char in cmd
        ichar = UInt(char)
        if char === '\\'
            print(outbuffer, "\\\\")
        elseif ichar <= 0x20 || char === ';'
            ichar %= UInt8
            print(outbuffer, "\\0x", bytes2hex(ichar))
        else
            print(outbuffer, char)
        end
    end
    return String(take!(outbuffer))
end

const SHELL = (
    prompt_start = si(() -> "\e]633;A\a"),
    prompt_end = si(() -> "\e]633;B\a"),
    output_start = si(() -> "\e]633;C\a"),
    output_end = si(function ()
        state = REPL_PROMPT_STATE[]
        REPL_PROMPT_STATE[] = REPLPromptStates.NoUpdate

        if state === REPLPromptStates.NoUpdate
            return ""
        elseif state === REPLPromptStates.NoStatus
            return "\e]633;D\a"
        else
            exitcode = state == REPLPromptStates.Error
            return "\e]633;D;$(Int(exitcode))\a"
        end
    end),
    update_cmd = si(function (cmd)
        nonce = SHELL_NONCE[]
        cmd = sanitize_shell_integration_string(cmd)
        if length(nonce) > 0
            "\e]633;E;$cmd;$nonce\a"
        else
            "\e]633;E;$cmd\a"
        end
    end),
    update_cwd = si(() -> "\e]633;P;Cwd=$(pwd())\a"),
    windows_compat = si(() -> "\e]633;P;IsWindows=True\a"),
    rich_integration = si(() -> "\e]633;P;HasRichCommandDetection=True\a")
)

as_func(x) = () -> x
as_func(x::Function) = x

const SHELL_NONCE = Ref("")
function install_vscode_shell_integration(prompt)
    if Sys.iswindows()
        print(stdout, SHELL.windows_compat())
    end
    print(stdout, SHELL.rich_integration())

    if haskey(ENV, "VSCODE_NONCE")
        SHELL_NONCE[] = ENV["VSCODE_NONCE"]
        delete!(ENV, "VSCODE_NONCE")
    end

    prefix = as_func(prompt.prompt_prefix)
    suffix = as_func(prompt.prompt_suffix)
    prompt.prompt_prefix = () -> string(SHELL.output_end(), SHELL.prompt_start(), prefix())
    prompt.prompt_suffix = () -> string(suffix(), SHELL.update_cwd(), SHELL.prompt_end())

    on_done = prompt.on_done
    prompt.on_done = function (mi, buf, ok)
        print(stdout, SHELL.update_cmd(String(take!(deepcopy(buf)))), SHELL.output_start())
        REPL_PROMPT_STATE[] = REPLPromptStates.NoStatus
        on_done(mi, buf, ok)
    end
end

if VERSION > v"1.9-"
    active_module = Base.active_module
else
    active_module() = Main
end

const HAS_REPL_TRANSFORM = Ref{Bool}(false)
function hook_repl(@nospecialize(repl))
    if HAS_REPL_TRANSFORM[]
        return
    end
    @_debug "installing REPL hook"  time=round(Int, time()*10)
    # Wait for the REPL interface to be set up by `run_frontend` rather than
    # calling `setup_interface` ourselves. Doing it early would ignore user
    # options (e.g. `auto_insert_closing_bracket`) set in other `atreplinit`
    # hooks or startup.jl. Since `hook_repl` is already called inside `@async`,
    # we can simply poll here.
    for i in 1:100  # wait up to 10s
        @_debug "wait for REPL interface: $i" time=round(Int, time()*10)
        isdefined(repl, :interface) && break
        sleep(0.1)
    end
    if !isdefined(repl, :interface)
        @warn "VSCodeServer: REPL interface not available after waiting, setting up manually"
        repl.interface = REPL.setup_interface(repl)
    end
    main_mode = get_main_mode(repl)

    if VERSION > v"1.5-"
        for i in 1:20 # repl backend should be set up after 10s -- fall back to the pre-ast-transform approach otherwise
            @_debug "wait for backend: $i" time=round(Int, time()*10)
            has_repl_backend() && break
            sleep(0.5)
        end
        if has_repl_backend()
            @_debug "backend found"  time=round(Int, time()*10)
            push!(Base.active_repl_backend.ast_transforms, ast -> transform_backend(ast, repl, main_mode))
            HAS_REPL_TRANSFORM[] = true
            @_debug "installing shell integration"  time=round(Int, time()*10)
            install_vscode_shell_integration(main_mode)
            @_debug "REPL AST transform installed"  time=round(Int, time()*10)
            return
        end
    end

    main_mode.on_done = REPL.respond(repl, main_mode; pass_empty = false) do line
        quote
            $(evalrepl)($(active_module)(), $line, $repl, $main_mode)
        end
    end
    @_debug "legacy REPL hook installed"  time=round(Int, time()*10)
    HAS_REPL_TRANSFORM[] = true
    return nothing
end

function try_hook_repl(@nospecialize(repl))
    @async try
        hook_repl(repl)
    catch err
        report_internal_error(err, catch_backtrace())
        @error "Failed to install rich REPL integration" ex=(err, catch_backtrace())
    end
end

has_repl_backend() = isdefined(Base, :active_repl_backend) && !isnothing(Base.active_repl_backend)

function transform_backend(ast, repl, main_mode)
    quote
        $(evalrepl)($(active_module)(), $(QuoteNode(ast)), $repl, $main_mode)
    end
end

const REPLPromptStates = (
    NoUpdate = 0,
    NoStatus = 1,
    Success = 2,
    Error = 3,
)

const REPL_PROMPT_STATE = Ref{Int}(REPLPromptStates.NoUpdate)
function evalrepl(m, line, repl, main_mode)
    did_notify = false
    return try
        try
            JSONRPC.send_notification(conn_endpoint[], "repl/starteval", nothing)
            did_notify = true
        catch err
            @_debug "Could not send repl/starteval notification" exception = (err, catch_backtrace())
        end
        r = run_with_backend() do
            fix_displays(; is_repl = true)
            f = () -> repleval(m, line, REPL.repl_filename(repl, main_mode.hist))
            PROGRESS_ENABLED[] ? Logging.with_logger(f, VSCodeLogger()) : f()
        end
        REPL_PROMPT_STATE[] = REPLPromptStates.Error
        if r isa EvalError
            # Guarded separately: a broken user `showerror` is not an internal
            # error and must not reach the crash-reporting catch below.
            try
                display_repl_error(stderr, r.err, r.bt)
            catch err
                Base.display_error(stderr, err, catch_backtrace())
            end
            return nothing
        elseif r isa EvalErrorStack
            set_error_global(r)
            try
                display_repl_error(stderr, r)
            catch err
                Base.display_error(stderr, err, catch_backtrace())
            end
            return nothing
        else
            REPL_PROMPT_STATE[] = REPLPromptStates.Success
            return r
        end
    catch err
        # This is for internal errors only; user-code errors were already
        # converted to an `EvalError` above.
        report_internal_error(err, catch_backtrace())
        Base.display_error(stderr, err, catch_backtrace())
        return nothing
    finally
        if did_notify
            try
                JSONRPC.send_notification(conn_endpoint[], "repl/finisheval", nothing)
            catch err
                @_debug "Could not send repl/finisheval notification" exception = (err, catch_backtrace())
            end
        end
    end
end

# don't inline this so we can find it in the stacktrace
@noinline function repleval(m, code::String, file)
    args = VERSION >= v"1.5" ? (REPL.softscope, m, code, file) : (m, code, file)
    return include_string(args...)
end

@noinline function repleval(m, code, _)
    return Base.eval(m, code)
end

replcontext(io, limitflag) = IOContext(
    io,
    :limit => true,
    :displaysize => get(stdout, :displaysize, (60, 120)),
    :stacktrace_types_limited => limitflag,
)

# basically the same as Base's `display_error`, with internal frames removed
display_repl_error(io, err::EvalError; unwrap=false) = display_repl_error(io, err.err, err.bt; unwrap = unwrap)

function display_repl_error(io, err, bt; unwrap = false)
    limitflag = Ref(false)

    st = stacktrace(crop_backtrace(bt))
    printstyled(io, "ERROR: "; bold = true, color = Base.error_color())
    showerror(replcontext(io, limitflag), err, st)
    if limitflag[]
        print(io, "Some type information was truncated. Use `show(err)` to see complete types.")
    end
    println(io)
end

function display_repl_error(io, stack::EvalErrorStack; unwrap = false)
    limitflag = Ref(false)

    printstyled(io, "ERROR: "; bold = true, color = Base.error_color())
    for (i, (err, bt)) in enumerate(reverse(stack.stack))
        i !== 1 && print(io, "\ncaused by: ")
        st = stacktrace(crop_backtrace(bt))
        showerror(replcontext(io, limitflag), unwrap && i == 1 ? unwrap_loaderror(err) : err, st)
        println(io)
    end

    if limitflag[]
        println(io, "Some type information was truncated. Use `show(err)` to see complete types.")
    end
end

function withpath(f, path)
    tls = task_local_storage()
    hassource = haskey(tls, :SOURCE_PATH)
    hassource && (path′ = tls[:SOURCE_PATH])
    tls[:SOURCE_PATH] = path
    try
        return f()
    finally
        hassource ? (tls[:SOURCE_PATH] = path′) : delete!(tls, :SOURCE_PATH)
    end
end
