using Test
using VSCodeServer

# A terminal that records whether it is in raw mode.
mutable struct ModeTerminal <: VSCodeServer.REPL.Terminals.UnixTerminal
    in_stream::IO
    out_stream::IO
    raw::Bool
end
VSCodeServer.REPL.Terminals.raw!(t::ModeTerminal, raw::Bool) = (t.raw = raw; true)

@testset "VSCodeServer" begin
    @testset "parse_mime_parameters" begin
        # Basic parameter parsing
        @testset "Basic parameters" begin
            @test VSCodeServer.parse_mime_parameters(";a=1") == Dict("a" => "1")
            @test VSCodeServer.parse_mime_parameters(";a=1;b=2") == Dict("a" => "1", "b" => "2")
            @test VSCodeServer.parse_mime_parameters(";foo=bar;baz=qux") == Dict("foo" => "bar", "baz" => "qux")
        end

        # Case insensitivity for parameter names
        @testset "Case insensitivity" begin
            @test VSCodeServer.parse_mime_parameters(";Id=value") == Dict("id" => "value")
            @test VSCodeServer.parse_mime_parameters(";ID=value") == Dict("id" => "value")
            @test VSCodeServer.parse_mime_parameters(";Title=test") == Dict("title" => "test")
        end

        # Whitespace handling (OWS)
        @testset "Whitespace handling" begin
            @test VSCodeServer.parse_mime_parameters("; a=1") == Dict("a" => "1")
            @test VSCodeServer.parse_mime_parameters(";a=1 ;b=2") == Dict("a" => "1", "b" => "2")
            @test VSCodeServer.parse_mime_parameters("; a=1 ; b=2 ") == Dict("a" => "1", "b" => "2")
            @test VSCodeServer.parse_mime_parameters(";\ta=1\t;\tb=2") == Dict("a" => "1", "b" => "2")
        end

        # Quoted strings
        @testset "Quoted strings" begin
            @test VSCodeServer.parse_mime_parameters(";title=\"hello world\"") == Dict("title" => "hello world")
            @test VSCodeServer.parse_mime_parameters(";a=\"1\";b=\"2\"") == Dict("a" => "1", "b" => "2")
            @test VSCodeServer.parse_mime_parameters(";title=\"\"") == Dict("title" => "")
        end

        # Quoted strings with semicolons
        @testset "Semicolons in quoted strings" begin
            @test VSCodeServer.parse_mime_parameters(";title=\"Report; Final\"") == Dict("title" => "Report; Final")
            @test VSCodeServer.parse_mime_parameters(";a=\"x;y;z\"") == Dict("a" => "x;y;z")
        end

        # Escape sequences in quoted strings
        @testset "Escape sequences" begin
            @test VSCodeServer.parse_mime_parameters(";title=\"a\\\"b\"") == Dict("title" => "a\"b")
            @test VSCodeServer.parse_mime_parameters(";title=\"a\\\\b\"") == Dict("title" => "a\\b")
            @test VSCodeServer.parse_mime_parameters(";title=\"\\\"quoted\\\"\"") == Dict("title" => "\"quoted\"")
            @test VSCodeServer.parse_mime_parameters(";path=\"C:\\\\Users\\\\file\"") == Dict("path" => "C:\\Users\\file")
        end

        # Token characters (all valid tchar)
        @testset "Token characters" begin
            @test VSCodeServer.parse_mime_parameters(";a-b=c-d") == Dict("a-b" => "c-d")
            @test VSCodeServer.parse_mime_parameters(";a_b=c_d") == Dict("a_b" => "c_d")
            @test VSCodeServer.parse_mime_parameters(";a.b=c.d") == Dict("a.b" => "c.d")
            @test VSCodeServer.parse_mime_parameters(";a+b=c+d") == Dict("a+b" => "c+d")
            @test VSCodeServer.parse_mime_parameters(";v1.0=1.0") == Dict("v1.0" => "1.0")
        end

        @testset "Unicode is allowed in quoted strings" begin
            # Non-ASCII UTF-8 characters in token
            @test VSCodeServer.parse_mime_parameters(";x=\"Résumé\"") == Dict("x" => "Résumé")
        end

        # Empty trailing parameter
        @testset "Empty trailing parameter" begin
            @test VSCodeServer.parse_mime_parameters(";a=1;") == Dict("a" => "1")
            @test VSCodeServer.parse_mime_parameters(";a=1; ") == Dict("a" => "1")
        end

        # Error cases
        @testset "Error cases" begin
            # Missing semicolon at start
            @test_throws ErrorException VSCodeServer.parse_mime_parameters("a=1")

            # Invalid parameter name (contains invalid characters)
            @test_throws ErrorException VSCodeServer.parse_mime_parameters(";a b=1")
            @test_throws ErrorException VSCodeServer.parse_mime_parameters(";\"quoted\"=value")

            # Missing equals sign
            @test_throws ErrorException VSCodeServer.parse_mime_parameters(";a")
            @test_throws ErrorException VSCodeServer.parse_mime_parameters(";a;b=2")

            # Whitespace around equals (not allowed per spec)
            @test_throws ErrorException VSCodeServer.parse_mime_parameters(";a =1")
            @test_throws ErrorException VSCodeServer.parse_mime_parameters(";a= 1")

            # Missing value
            @test_throws ErrorException VSCodeServer.parse_mime_parameters(";a=")

            # Unterminated quoted string
            @test_throws ErrorException VSCodeServer.parse_mime_parameters(";title=\"unterminated")

            # Unterminated escape sequence
            @test_throws ErrorException VSCodeServer.parse_mime_parameters(";title=\"test\\")

            # Invalid character after parameter
            @test_throws ErrorException VSCodeServer.parse_mime_parameters(";a=1 b=2")

            # Non-ASCII UTF-8 characters in parameter name
            @test_throws ErrorException VSCodeServer.parse_mime_parameters(";Résumé=abc")

            # Non-ASCII UTF-8 characters in parameter value in token form (unquoted)
            @test_throws ErrorException VSCodeServer.parse_mime_parameters(";abc=Résumé")
        end
    end

    @testset "repl_getcompletions_request" begin
        # https://github.com/julia-vscode/julia-vscode/issues/3867
        Core.eval(Main, :(completion_test_nt = NamedTuple{(Symbol("hello world"), :normal)}((1, 2))))

        line = "completion_test_nt.var\"he"
        params = VSCodeServer.GetCompletionsRequestParams(line, "Main")
        items = VSCodeServer.repl_getcompletions_request(nothing, params, nothing)

        # the plumbing must reflect the running Julia's own REPLCompletions
        cs, replace_range, _ = VSCodeServer.REPLCompletions.completions(line, lastindex(line), Main)
        filter!(VSCodeServer.is_target_completion, cs)
        @test length(items) == length(cs)
        # ASCII text, so UTF-16 units == characters
        expected_prefix_length = length(line[replace_range])
        for item in items
            @test item.prefixLength == expected_prefix_length
        end

        if VERSION >= v"1.10"
            # modern REPLCompletions treats `var"he` as a single identifier
            # prefix and returns quoted completion texts
            @test any(item -> item.label == "var\"hello world\"", items)
            @test expected_prefix_length == sizeof("var\"he")
        end

        # non-ASCII before the completion site must not skew the prefix length
        Core.eval(Main, :(αβγ_completion_test = (normal = 1,)))
        line2 = "αβγ_completion_test.nor"
        params2 = VSCodeServer.GetCompletionsRequestParams(line2, "Main")
        items2 = VSCodeServer.repl_getcompletions_request(nothing, params2, nothing)
        @test any(item -> item.label == "normal" && item.prefixLength == 3, items2)
    end

    @testset "extract_mime_id" begin
        # No parameters
        @testset "No parameters" begin
            mime_type, id, title = VSCodeServer.extract_mime_id(MIME("text/plain"))
            @test mime_type == "text/plain"
            @test ismissing(id)
            @test ismissing(title)
        end

        # With id parameter
        @testset "With id" begin
            mime_type, id, title = VSCodeServer.extract_mime_id(MIME("application/vnd.julia-vscode.custompane+html;id=my-pane"))
            @test mime_type == "application/vnd.julia-vscode.custompane+html"
            @test id == "my-pane"
            @test ismissing(title)
        end

        # With both id and title
        @testset "With id and title" begin
            mime_type, id, title = VSCodeServer.extract_mime_id(MIME("application/vnd.julia-vscode.custompane+html;id=pane1;title=MyTitle"))
            @test mime_type == "application/vnd.julia-vscode.custompane+html"
            @test id == "pane1"
            @test title == "MyTitle"
        end

        # With quoted title containing semicolons
        @testset "Complex title" begin
            mime_type, id, title = VSCodeServer.extract_mime_id(MIME("application/vnd.julia-vscode.custompane+html;id=report;title=\"Q4 Report; Final Version\""))
            @test mime_type == "application/vnd.julia-vscode.custompane+html"
            @test id == "report"
            @test title == "Q4 Report; Final Version"
        end

        # Other parameters ignored
        @testset "Other parameters ignored" begin
            mime_type, id, title = VSCodeServer.extract_mime_id(MIME("text/html;id=test;charset=utf-8;title=foo"))
            @test mime_type == "text/html"
            @test id == "test"
            @test title == "foo"
        end
    end

    @testset "is_user_interrupt" begin
        @test VSCodeServer.is_user_interrupt(InterruptException())
        @test !VSCodeServer.is_user_interrupt(ErrorException("boom"))
        @test !VSCodeServer.is_user_interrupt(ArgumentError("boom"))

        # `@sync` wraps a failing child task, and the message loop runs under one.
        @test VSCodeServer.is_user_interrupt(CompositeException([InterruptException()]))
        @test VSCodeServer.is_user_interrupt(
            CompositeException([InterruptException(), InterruptException()])
        )
        @test !VSCodeServer.is_user_interrupt(
            CompositeException([InterruptException(), ErrorException("boom")])
        )
        # An empty `CompositeException` says nothing about an interrupt.
        @test !VSCodeServer.is_user_interrupt(CompositeException())

        if isdefined(Base, :TaskFailedException)
            interrupted = @task throw(InterruptException())
            schedule(interrupted)
            @test VSCodeServer.is_user_interrupt(try
                wait(interrupted)
            catch err
                err
            end)

            failed = @task error("boom")
            schedule(failed)
            @test !VSCodeServer.is_user_interrupt(try
                wait(failed)
            catch err
                err
            end)
        end
    end

    @testset "set_repl_raw_mode" begin
        # As around code typed at the prompt, bracketed paste is off while raw mode is off.
        term = ModeTerminal(Base.BufferStream(), IOBuffer(), true)
        paste = isdefined(VSCodeServer.REPL.Terminals, :enable_bracketed_paste)
        VSCodeServer.set_repl_raw_mode(term, false)
        @test !term.raw
        if paste
            @test String(take!(term.out_stream)) == "\e[?2004l"
        end
        VSCodeServer.restore_repl_raw_mode(term)
        @test term.raw
        if paste
            @test String(take!(term.out_stream)) == "\e[?2004h"
        end
    end

    if VERSION >= v"1.12-"
        @testset "line_modify_lock" begin
            # The line editor reads a keystroke while holding this lock, which
            # `hold_repl_input` takes to keep the input for the evaluated code. Without the
            # lock, the hold does nothing.
            MIState = VSCodeServer.LineEdit.MIState
            @test hasfield(MIState, :line_modify_lock) &&
                  fieldtype(MIState, :line_modify_lock) <: ReentrantLock

            # If a later Julia removes the field or changes its type, the evaluation runs
            # without the hold.
            l = ReentrantLock()
            other = Threads.SpinLock()
            @test VSCodeServer.repl_input_lock((line_modify_lock = l,)) === l
            @test VSCodeServer.repl_input_lock((line_modify_lock = other,)) === nothing
            @test VSCodeServer.repl_input_lock((current_mode = nothing,)) === nothing
            @test VSCodeServer.repl_input_lock(nothing) === nothing
        end

        @testset "hold_repl_input" begin
            # Reads like the line editor of Julia 1.12 and later: it waits for input
            # without consuming it, then, while holding the lock, ends the prompt if the
            # input has ended or reads a key.
            l = ReentrantLock()
            input = Base.BufferStream()
            editor_got = UInt8[]
            editor = @async while true
                eof(input)
                ended = @lock(l, eof(input) || (push!(editor_got, read(input, UInt8)); false))
                ended && break
            end
            yield()

            # Types a key while `f` runs, gives the line editor time to take it, and then
            # reads it if it is still there.
            function type_and_read(key)
                write(input, UInt8(key))
                sleep(0.2)
                return bytesavailable(input) > 0 ? Char(read(input, UInt8)) : nothing
            end

            # The input written while `f` runs reaches `f`, not the line editor.
            got = VSCodeServer.hold_repl_input(() -> type_and_read('a'), l, input)
            @test got == 'a'
            @test isempty(editor_got)

            # The line editor saw that key and waits for the lock with nothing left to
            # read. The next evaluation must neither wait for it nor lose input to it.
            held = false
            got = VSCodeServer.hold_repl_input(l, input) do
                held = VSCodeServer.REPL_INPUT_HOLD[].held
                return type_and_read('b')
            end
            @test held
            @test got == 'b'
            @test isempty(editor_got)

            # https://github.com/julia-vscode/julia-vscode/issues/785
            # A loop that calls `readline()` gets every line typed while it runs, and none
            # of them reaches the line editor. Without the hold, the loop would wait for
            # lines that the line editor took.
            typist = @async for s in ("a", "b", "c", "d", "e")
                sleep(0.1)
                write(input, s, "\n")
            end
            got = VSCodeServer.hold_repl_input(l, input) do
                loop = @async [readline(input) for n in 1:5]
                return timedwait(() -> istaskdone(loop), 5.0) === :ok ? fetch(loop) : nothing
            end
            wait(typist)
            @test got == ["a", "b", "c", "d", "e"]
            @test isempty(editor_got)

            # Once no evaluation runs, the line editor reads the input again.
            write(input, UInt8('c'))
            @test timedwait(() -> editor_got == [UInt8('c')], 5.0) === :ok

            # An error in `f` gives the input back to the line editor as well.
            @test_throws ErrorException VSCodeServer.hold_repl_input(() -> error("boom"), l, input)
            write(input, UInt8('d'))
            @test timedwait(() -> editor_got == UInt8['c', 'd'], 5.0) === :ok

            # Ctrl+D with raw mode off ends the input of the code, as closing `input` does
            # here. Once the evaluation is done, the input must not be ended any more:
            # the line editor would end its prompt, and with it the REPL.
            term = ModeTerminal(input, IOBuffer(), true)
            typist = @async begin
                sleep(0.1)
                write(input, "e\n")
                sleep(0.1)
                close(input)
            end
            got = VSCodeServer.hold_repl_input(l, input) do
                try
                    VSCodeServer.set_repl_raw_mode(term, false)
                    loop = @async readlines(input)
                    return timedwait(() -> istaskdone(loop), 5.0) === :ok ? fetch(loop) : nothing
                finally
                    VSCodeServer.restore_repl_raw_mode(term)
                end
            end
            wait(typist)
            @test got == ["e"]
            @test term.raw
            sleep(0.2)
            @test !istaskdone(editor)
            @test isopen(input)
            isopen(input) && write(input, UInt8('f'))
            @test timedwait(() -> editor_got == UInt8['c', 'd', 'f'], 5.0) === :ok

            # An interrupt, which `repl_interrupt_notification` throws into the task that
            # runs the evaluation, ends the evaluation while it waits for input. The
            # terminal is then in raw mode again, and the line editor reads the input.
            term = ModeTerminal(input, IOBuffer(), true)
            evaluation = @async VSCodeServer.hold_repl_input(l, input) do
                try
                    VSCodeServer.set_repl_raw_mode(term, false)
                    return readline(input)
                finally
                    VSCodeServer.restore_repl_raw_mode(term)
                end
            end
            # Once raw mode is off, the evaluation does not yield until it waits in
            # `readline`.
            @test timedwait(() -> !term.raw, 5.0) === :ok
            schedule(evaluation, InterruptException(); error = true)
            @test timedwait(() -> istaskdone(evaluation), 5.0) === :ok
            @test istaskfailed(evaluation) && evaluation.exception isa InterruptException
            @test term.raw
            write(input, UInt8('g'))
            @test timedwait(() -> editor_got == UInt8['c', 'd', 'f', 'g'], 5.0) === :ok

            # If the task that holds the lock fails, the next evaluation starts another
            # one rather than reusing it.
            redirect_stderr(devnull) do
                VSCodeServer.hold_repl_input(l, input) do
                    hold = VSCodeServer.REPL_INPUT_HOLD[]
                    schedule(hold.task, ErrorException("hold failed"); error = true)
                    return timedwait(() -> istaskdone(hold.task), 5.0)
                end
            end
            @test istaskfailed(VSCodeServer.REPL_INPUT_HOLD[].task)
            got = VSCodeServer.hold_repl_input(() -> type_and_read('h'), l, input)
            @test got == 'h'
            @test editor_got == UInt8['c', 'd', 'f', 'g']
            write(input, UInt8('i'))
            @test timedwait(() -> editor_got == UInt8['c', 'd', 'f', 'g', 'i'], 5.0) === :ok

            close(input)
            @test timedwait(() -> istaskdone(editor), 5.0) === :ok

            # After Esc, the line editor holds the lock while it waits for the next key.
            # The first evaluation then waits for the lock only briefly and runs without
            # the hold, and the next one does not wait at all.
            l2 = ReentrantLock()
            input2 = Base.BufferStream()
            blocked = @async @lock l2 read(input2, UInt8)
            yield()
            f = () -> VSCodeServer.REPL_INPUT_HOLD[].held
            t1 = @elapsed held1 = VSCodeServer.hold_repl_input(f, l2, input2)
            t2 = @elapsed held2 = VSCodeServer.hold_repl_input(f, l2, input2)
            @test !held1 && !held2
            @test t1 < 0.5
            @test t2 < 0.05
            # The next key goes to the line editor, and the hold works again after it.
            write(input2, UInt8('j'))
            @test fetch(blocked) == UInt8('j')
            @test timedwait(() -> VSCodeServer.REPL_INPUT_HOLD[].held, 5.0) === :ok
            close(input2)
            VSCodeServer.REPL_INPUT_HOLD[] = nothing
        end
    end
end
