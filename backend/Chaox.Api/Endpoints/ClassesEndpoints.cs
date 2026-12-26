using Chaox.Api.Auth;
using Chaox.Application.Authorization;
using Chaox.Application.Classes;
using Chaox.Domain;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Runtime.Profiles;
using Jagveer.Platform.Runtime.RateLimits;
using Jagveer.Platform.Runtime.SignIn;
using MediatR;

namespace Chaox.Api.Endpoints;

/// <summary>
/// Classes (docs/CONTRACTS.md, "Classes"): editors hand a simulation out and open the copies, and whoever has the class's address in
/// the <c>X-Chaox-Link</c> header takes one. API keys and assistants have no part in it.
/// </summary>
public static class ClassesEndpoints
{
    public static IEndpointRouteBuilder MapClassEndpoints(this IEndpointRouteBuilder app)
    {
        var classes = app.MapGroup("/simulations/{simulationId:guid}/classes").WithTags("Classes").RequireAuthorization();

        classes.MapGet("", async (Guid simulationId, Caller caller, ISender sender, SecretLinkAddresses addresses, CancellationToken ct) =>
                (await sender.Send(new ListClassesQuery(caller.Id, simulationId), ct)).Select(item => ClassResponse.From(item, addresses)))
            .WithName("ListClasses")
            .WithSummary("The simulation's classes, newest first. Editors only.")
            .Produces<ClassResponse[]>();

        classes.MapPost("", async (Guid simulationId, CreateClassRequest body, Caller caller, ISender sender, SecretLinkAddresses addresses,
                HttpResponse response, CancellationToken ct) =>
            {
                var (item, revision) = await sender.Send(new CreateClassCommand(caller.Id, simulationId, body.Name, body.ExpectedRevision), ct);
                response.Headers["X-Chaox-Revision"] = revision;
                return ClassResponse.From(item, addresses);
            })
            .WithName("CreateClass")
            .WithSummary("Hand the simulation's saved code and files out to a class. X-Chaox-Revision is the draft's revision after it.")
            .Produces<ClassResponse>()
            .ProducesProblem(StatusCodes.Status409Conflict);

        classes.MapPatch("/{classId:guid}", async (Guid simulationId, Guid classId, ChangeClassRequest body, Caller caller, ISender sender, CancellationToken ct) =>
            {
                await sender.Send(new CloseClassCommand(caller.Id, simulationId, classId, body.Closed), ct);
                return Results.NoContent();
            })
            .WithName("ChangeClass")
            .WithSummary("Stop new copies, or let people take them again.")
            .Produces(StatusCodes.Status204NoContent);

        classes.MapDelete("/{classId:guid}", async (Guid simulationId, Guid classId, Caller caller, ISender sender, CancellationToken ct) =>
            {
                await sender.Send(new DeleteClassCommand(caller.Id, simulationId, classId), ct);
                return Results.NoContent();
            })
            .WithName("DeleteClass")
            .WithSummary("End a class. Everyone keeps their copy, and nobody else can open it any more.")
            .Produces(StatusCodes.Status204NoContent);

        classes.MapGet("/{classId:guid}/copies", async (Guid simulationId, Guid classId, Caller caller, ISender sender, SecretLinkAddresses addresses,
                string? cursor, int? limit, CancellationToken ct) =>
            {
                var page = await sender.Send(new ListClassCopiesQuery(caller.Id, simulationId, classId, cursor, limit), ct);
                return page.With(page.Items.Select(copy => ClassCopyResponse.From(copy, addresses)).ToList());
            })
            .WithName("ListClassCopies")
            .WithSummary("The copies in the class, the last one taken first.")
            .Produces<ListPage<ClassCopyResponse>>();

        classes.MapDelete("/{classId:guid}/copies/{copyId:guid}", async (Guid simulationId, Guid classId, Guid copyId, Caller caller, ISender sender,
                CancellationToken ct) =>
            {
                await sender.Send(new RemoveClassCopyCommand(caller.Id, simulationId, classId, copyId), ct);
                return Results.NoContent();
            })
            .WithName("RemoveClassCopy")
            .WithSummary("Take a copy out of the class. It stays with whoever took it.")
            .Produces(StatusCodes.Status204NoContent);

        var invitation = app.MapGroup("/class").WithTags("Classes");

        invitation.MapGet("", async (Caller? caller, ISender sender, CancellationToken ct) =>
                InvitationResponse.From(await sender.Send(new GetInvitationQuery(caller?.Id), ct)))
            .WelcomeVisitors()
            .WithName("GetClassInvitation")
            .WithSummary("What the class hands out whose address is in the X-Chaox-Link header.")
            .Produces<InvitationResponse>()
            .Produces(StatusCodes.Status404NotFound);

        invitation.MapPost("/copy", async (Caller caller, ISender sender, CancellationToken ct) => new ClassCopyTakenResponse(await sender.Send(new TakeCopyCommand(caller.Id), ct)))
            .RequireAuthorization()
            .Limit("classes", 10)
            .WithName("TakeClassCopy")
            .WithSummary("Take a copy into the caller's Personal workspace. The one they have in this class, if there is one.")
            .Produces<ClassCopyTakenResponse>()
            .Produces(StatusCodes.Status404NotFound)
            .ProducesProblem(StatusCodes.Status402PaymentRequired)
            .ProducesProblem(StatusCodes.Status409Conflict);
        return app;
    }

    /// <param name="Name">Up to 100 characters.</param>
    /// <param name="ExpectedRevision">If set, only hand out this draft revision.</param>
    public sealed record CreateClassRequest(string? Name, string? ExpectedRevision = null);

    /// <param name="Closed">Nobody can take a copy.</param>
    public sealed record ChangeClassRequest(bool Closed);

    /// <param name="Url">Where the class takes its copies.</param>
    /// <param name="VersionId">The version that everyone gets.</param>
    /// <param name="Copies">How many copies are in it now.</param>
    public sealed record ClassResponse(
        Guid Id, string Name, string Url, Guid VersionId, int VersionNumber, int Copies, bool Closed, DateTime CreatedAtUtc)
    {
        internal static ClassResponse From(ClassItem item, SecretLinkAddresses addresses) => new(
            item.Class.Id, item.Class.Name, addresses.OfClass(item.Class.Id), item.Class.VersionId, item.VersionNumber, item.Copies,
            item.Class.ClosedAtUtc is not null, item.Class.CreatedAtUtc);
    }

    /// <param name="Id">For taking it out of the class.</param>
    /// <param name="Url">Opens the copy as it is saved, for those who can edit the class's simulation.</param>
    /// <param name="SavedAtUtc">When its code or files were last saved.</param>
    public sealed record ClassCopyResponse(
        Guid Id, Guid SimulationId, ProfileSummary Student, string Url, DateTime JoinedAtUtc, DateTime SavedAtUtc)
    {
        internal static ClassCopyResponse From(ClassCopy copy, SecretLinkAddresses addresses) => new(
            copy.Link.Id, copy.Link.SimulationId, copy.Student, addresses.Of(copy.Link.Id), copy.Link.CreatedAtUtc, copy.SavedAtUtc);
    }

    /// <param name="By">Whose simulation it is: they can open the copies.</param>
    /// <param name="CopyId">The caller's copy, when they took one.</param>
    /// <param name="Room">Whether the caller's Personal workspace has room for a copy; null without sign-in.</param>
    public sealed record InvitationResponse(
        string Name, string Simulation, string? Description, string By, bool Closed, Guid? CopyId, bool? Room)
    {
        internal static InvitationResponse From(Invitation it) => new(
            it.Class.Name, it.Simulation, it.Description, it.By, it.Class.ClosedAtUtc is not null, it.CopyId, it.Room);
    }

    /// <param name="CopyId">The caller's copy: a simulation in their Personal workspace.</param>
    public sealed record ClassCopyTakenResponse(Guid CopyId);
}
