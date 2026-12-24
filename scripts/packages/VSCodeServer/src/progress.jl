struct VSCodeLogger <: Logging.AbstractLogger
    parent::Union{Nothing, Logging.AbstractLogger}
    notebook_execution::Union{Nothing, Int}
end
VSCodeLogger(parent=nothing) = VSCodeLogger(parent, nothing)

const logger_lock = ReentrantLock()
function Logging.handle_message(j::VSCodeLogger, level, message, _module,
    group, id, file, line; kwargs...)
    # Logging catches errors from handle_message and logs them again. An interrupt
    # delivered while flushing notebook progress must reach the running cell.
    if j.notebook_execution !== nothing && group === :logevent_error
        exception = get(kwargs, :exception, nothing)
        exception isa Tuple{InterruptException,Any} && throw(first(exception))
    end
    try_process_progress(level, message, _module, group, id, file, line; kwargs...) do progress
        lock(logger_lock)
        try
            if j.notebook_execution === nothing
                JSONRPC.send_notification(conn_endpoint[], "repl/updateProgress", progress)
            else
                # Child tasks inherit the logger and may report after another cell has started.
                # Keep the full UUID as a string across the JavaScript boundary.
                JSONRPC.send_notification(conn_endpoint[], "notebook/updateProgress", (
                    executionOrder = j.notebook_execution, id = string(progress.id),
                    name = progress.name, fraction = progress.fraction, done = progress.done,
                ))
            end
            JSONRPC.flush(conn_endpoint[])
            # flush drains the queue. Let the writer finish the pending socket write
            # before a CPU-bound cell takes control again.
            j.notebook_execution === nothing || yield()
        catch err
            j.notebook_execution !== nothing && err isa InterruptException && rethrow()
            @_debug "Failed to send progress update" exception=(err, catch_backtrace())
            return nothing
        finally
            unlock(logger_lock)
        end
    end

    previous_logger = get_previous_logger(j)

    # Let the parent logger apply its usual filters, including for progress events.
    if (Base.invokelatest(Logging.min_enabled_level, previous_logger) <= Logging.LogLevel(level) ||
        Base.CoreLogging.env_override_minlevel(group, _module)) &&
       Base.invokelatest(Logging.shouldlog, previous_logger, level, _module, group, id)
        Logging.handle_message(previous_logger, level, message, _module,
            group, id, file, line; kwargs...)
    end
    return nothing
end

Logging.shouldlog(::VSCodeLogger, level, _module, group, id) = true

Logging.catch_exceptions(::VSCodeLogger) = true

function Logging.min_enabled_level(j::VSCodeLogger)
    min(Base.invokelatest(Logging.min_enabled_level, get_previous_logger(j)), Logging.LogLevel(-1))
end

prevent_logger_recursion(l) = l
function prevent_logger_recursion(::VSCodeLogger)
    l = FALLBACK_CONSOLE_LOGGER_REF[]
    Logging.with_logger(l) do
        @warn "Infinite recursion detected in logger setup. `VSCodeServer.VSCodeLogger` may not be used as a global logger!" _id=:vslogrecwarn maxlog=1
    end
    return l
end
get_previous_logger(j::VSCodeLogger) = prevent_logger_recursion(something(j.parent, Logging.global_logger()))

const progresslogging_pkgid = Base.PkgId(
    Base.UUID("33c8b6b6-d38a-422a-b730-caa89a2f386c"),
    "ProgressLogging"
)

"""
    try_process_progress(f, args...; kwargs...) -> nothing or Some(ans)

Try to process logging record by a function `f(::Progress) -> ans`.  Arguments
`args` and `kwargs` are the ones passed to ```Logging.handle_message`.  Return
`Some(ans)` if it is a progress record.
"""
function try_process_progress(f, args...; kwargs...)
    m = get(Base.loaded_modules, progresslogging_pkgid, nothing)
    m === nothing && return nothing
    isdefined(m, :asprogress) || return nothing
    Base.invokelatest() do
        progress = m.asprogress(args...; kwargs...)
        progress === nothing && return nothing
        return Some(f(progress))
    end
end
