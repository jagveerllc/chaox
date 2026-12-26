using System.Text.Json;
using Chaox.Application.Agents;
using Chaox.Application.Authorization;
using Chaox.Domain.Runs;
using Chaox.Domain.Simulations;
using Chaox.Domain.Sweeps;
using Chaox.Domain.Users;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Accounts.Client;
using Jagveer.Platform.Contracts.Accounts;
using Jagveer.Platform.Contracts.Problems;
using Jagveer.Platform.Runtime.Accounts;
using Jagveer.Platform.Runtime.SignIn;
using Microsoft.Extensions.Logging;

namespace Chaox.Application.Runs.EndNotices;

/// <summary>
/// Sends the emails about runs and sweeps that have ended, then forgets who asked. Someone who can no longer see the run gets
/// none. Two servers may send the same one: Accounts sends one email for each notice.
/// </summary>
public sealed class EndNoticeSender(
    IEndNoticeRepository notices,
    IRunRepository runs,
    ISweepRepository sweeps,
    ISimulationRepository simulations,
    IUserRepository users,
    IAccessControlService access,
    WorkspaceRefresh refresh,
    EmailClient email,
    AppInstance app,
    ILogger<EndNoticeSender> logger)
{
    private const int BatchSize = 50;

    /// <summary>What an email says about a run or a sweep.</summary>
    private sealed record Ending(Guid WorkspaceId, Guid? SimulationId, string Title, string? Name, string? Detail, Func<Workspace, string> Url);

    /// <summary>One batch. While Accounts is away nothing is sent, and the next pass goes on.</summary>
    public async Task SendDueAsync(CancellationToken cancellationToken)
    {
        foreach (var notice in await notices.GetDueAsync(BatchSize, cancellationToken))
        {
            try
            {
                if (await WriteAsync(notice, cancellationToken) is { } message)
                    await email.SendAsync(message, cancellationToken);
            }
            catch (AccountsUnavailableException ex)
            {
                logger.LogWarning(ex, "Emails about ended runs wait until Accounts is back");
                return;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                logger.LogError(ex, "The email about the end of run {RunId} or sweep {SweepId} couldn't be sent", notice.RunId, notice.SweepId);
            }
            await notices.RemoveAsync(notice.UserId, notice.RunId, notice.SweepId, cancellationToken);
        }
    }

    /// <returns>Null when there is nothing to tell this person any more.</returns>
    private async Task<AppEmail?> WriteAsync(EndNotice notice, CancellationToken cancellationToken)
    {
        if (await users.GetByIdAsync(notice.UserId, cancellationToken) is not { } user ||
            await EndingAsync(notice, cancellationToken) is not { } ending)
            return null;

        // A run can go on for an hour, and a sweep for longer, after they closed the app.
        await refresh.RefreshAsync(user.Sub, cancellationToken);
        if (await access.GetMembershipAsync(user.Id, ending.WorkspaceId, cancellationToken) is not { Workspace: var workspace })
            return null;

        Simulation? simulation = null;
        if (ending.SimulationId is { } simulationId &&
            (simulation = await simulations.GetByIdAsync(simulationId, cancellationToken)) is null)
            return null;

        var about = string.Join(" · ", new[] { ending.Name is { } name ? $"“{name}”" : null, simulation?.Name }.OfType<string>());
        var place = $"It’s in the workspace {workspace.Name}.";
        return new AppEmail(user.Sub, EmailKind.Activity, about.Length > 0 ? $"{ending.Title}: {about}" : ending.Title, $"end-notice-{notice.Id:N}")
        {
            Intro = ending.Detail is { } detail ? $"{detail}\n\n{place}" : place,
            Action = new EmailAction("Open it", ending.Url(workspace))
        };
    }

    private async Task<Ending?> EndingAsync(EndNotice notice, CancellationToken cancellationToken)
    {
        if (notice.RunId is { } runId)
        {
            if (await runs.GetByIdAsync(runId, cancellationToken) is not { } run)
                return null;
            var kind = run.Kind == RunKind.Batch ? "Batch" : "Quick";
            return new Ending(run.WorkspaceId, run.SimulationId, $"{kind} run {Word(run.Status)}", run.Name, Message(run.ErrorJson),
                workspace => SimulationLinks.Run(app.PublicUrl, run, workspace.Slug));
        }

        if (notice.SweepId is not { } sweepId || await sweeps.FindAsync(sweepId, cancellationToken) is not { } sweep)
            return null;
        var count = $"{sweep.Done} of {sweep.Total} runs{(sweep.Failed > 0 ? $", {sweep.Failed} without a result" : "")}.";
        return new Ending(sweep.WorkspaceId, sweep.SimulationId, $"Sweep {Word(sweep.Status)}", null,
            Message(sweep.ErrorJson) is { } message ? $"{count} {message}" : count,
            workspace => SimulationLinks.Sweep(app.PublicUrl, sweep, workspace.Slug));
    }

    private static string Word(RunStatus status) => status switch
    {
        RunStatus.Completed => "completed",
        RunStatus.TimeLimit => "stopped at its time limit",
        RunStatus.Failed => "failed",
        RunStatus.Canceled => "was canceled",
        _ => "couldn’t be carried out"
    };

    private static string Word(SweepStatus status) => status switch
    {
        SweepStatus.Completed => "completed",
        SweepStatus.Partial => "ended early",
        SweepStatus.Canceled => "was canceled",
        _ => "failed"
    };

    /// <summary>What went wrong, if anything did.</summary>
    private static string? Message(string? errorJson)
    {
        if (errorJson is null)
            return null;
        using var error = JsonDocument.Parse(errorJson);
        return error.RootElement.TryGetProperty("message", out var message) && message.GetString() is { Length: > 0 } text ? text : null;
    }
}
