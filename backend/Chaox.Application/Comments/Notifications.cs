using Chaox.Domain;
using Chaox.Domain.Users;
using FluentValidation;
using Jagveer.Platform.Accounts.Client;
using Jagveer.Platform.Contracts;
using Jagveer.Platform.Contracts.Notifications;
using Jagveer.Platform.Runtime.Email;
using MediatR;

namespace Chaox.Application.Comments;

/// <summary>A person's notifications, newest first: comments on what they made, on copies in their classes, and where they commented too.</summary>
public sealed record ListNotificationsQuery(Guid UserId, bool Unread = false, string? Cursor = null, int? Limit = null)
    : IRequest<ListPage<NotificationItem>>;

public sealed class ListNotificationsQueryHandler(ICommentRepository comments) : IRequestHandler<ListNotificationsQuery, ListPage<NotificationItem>>
{
    public async Task<ListPage<NotificationItem>> Handle(ListNotificationsQuery request, CancellationToken cancellationToken)
    {
        var page = await comments.ListNewsAsync(request.UserId, request.Unread, request.Cursor, request.Limit, cancellationToken);
        return page.With(page.Items.Select(Write).ToList());
    }

    private static NotificationItem Write(CommentNews news)
    {
        var author = news.Author.Name ?? "@" + news.Author.Handle;
        var what = news.Comment.RunId is not null ? "run of" : news.Comment.SweepId is not null ? "sweep of" : "draft of";
        return new NotificationItem(
            news.Comment.Id,
            news.Location.Class is { } copies ? $"{author} commented on the {what} {news.Location.Name} in the class {copies}"
            : news.TheirWork ? $"{author} commented on your {what} {news.Location.Name}"
            : $"{author} also commented on the {what} {news.Location.Name}",
            news.Comment.CreatedAtUtc, news.ReadAtUtc)
        {
            By = author,
            Quote = news.Comment.Text,
            Url = news.Location.Url
        };
    }
}

/// <summary>What is new since the person last had their notifications in front of them.</summary>
public sealed record CountNotificationsQuery(Guid UserId) : IRequest<int>;

public sealed class CountNotificationsQueryHandler(ICommentRepository comments, IUserRepository users) : IRequestHandler<CountNotificationsQuery, int>
{
    public async Task<int> Handle(CountNotificationsQuery request, CancellationToken cancellationToken) =>
        await users.GetByIdAsync(request.UserId, cancellationToken) is { } user
            ? await comments.CountNewsAsync(user.Id, user.NotificationsSeenAtUtc, cancellationToken)
            : 0;
}

/// <summary>The person has their notifications open.</summary>
public sealed record SeeNotificationsCommand(Guid UserId) : IRequest;

public sealed class SeeNotificationsCommandHandler(IUserRepository users, TimeProvider time) : IRequestHandler<SeeNotificationsCommand>
{
    public async Task Handle(SeeNotificationsCommand request, CancellationToken cancellationToken)
    {
        if (await users.GetByIdAsync(request.UserId, cancellationToken) is not { } user)
            return;
        user.SeeNotifications(time.GetUtcNow().UtcDateTime);
        await users.SaveChangesAsync(cancellationToken);
    }
}

/// <param name="Ids">Null: all of them.</param>
public sealed record ReadNotificationsCommand(Guid UserId, IReadOnlyList<Guid>? Ids) : IRequest;

public sealed class ReadNotificationsCommandValidator : AbstractValidator<ReadNotificationsCommand>
{
    public ReadNotificationsCommandValidator() =>
        RuleFor(x => x.Ids).Must(ids => ids is null || ids.Count <= 100).WithMessage("Send at most 100 ids.");
}

public sealed class ReadNotificationsCommandHandler(ICommentRepository comments, TimeProvider time) : IRequestHandler<ReadNotificationsCommand>
{
    public Task Handle(ReadNotificationsCommand request, CancellationToken cancellationToken) =>
        comments.ReadNewsAsync(request.UserId, request.Ids, time.GetUtcNow().UtcDateTime, cancellationToken);
}

/// <summary>What the shared packages email people about when they haven't seen it.</summary>
public sealed class UnseenNotifications(ICommentRepository comments, IUserRepository users, ISender sender) : IUnseenNotifications
{
    public async Task<IReadOnlyList<NotificationReader>> PeopleAsync(DateTimeOffset from, DateTimeOffset to, CancellationToken ct) =>
        (await comments.ListUnreadAsync(from.UtcDateTime, to.UtcDateTime, ct))
        .Select(p => new NotificationReader(p.Sub, p.LatestAtUtc, p.SeenAtUtc, p.MailedAtUtc)).ToList();

    public async Task<IReadOnlyList<NotificationItem>> ReadAsync(string sub, DateTimeOffset from, DateTimeOffset to, CancellationToken ct) =>
        await users.GetBySubAsync(sub, ct) is { } user
            ? (await sender.Send(new ListNotificationsQuery(user.Id, Unread: true, Limit: EmailClient.MaxItems), ct))
                .Items.Where(n => n.CreatedAt > from && n.CreatedAt <= to).ToList()
            : [];

    public async Task SetMailedAsync(string sub, DateTimeOffset to, CancellationToken ct)
    {
        if (await users.GetBySubAsync(sub, ct) is not { } user)
            return;
        user.MailNotifications(to.UtcDateTime);
        await users.SaveChangesAsync(ct);
    }
}
