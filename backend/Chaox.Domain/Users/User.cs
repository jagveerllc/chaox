namespace Chaox.Domain.Users;

/// <summary>
/// A signed-in person. Accounts keeps the profile; the app keeps the subject and the name to show next to their work.
/// </summary>
public class User
{
    public const int MaxSubLength = 255;
    public const int MaxNameLength = 200;

    public Guid Id { get; private set; }

    /// <summary>Their id in Accounts (<c>sub</c>), the same in every app.</summary>
    public string Sub { get; private set; } = string.Empty;

    /// <summary>The name in the person's newest access token, or null when it carries none.</summary>
    public string? Name { get; private set; }

    public DateTime CreatedAtUtc { get; private set; }

    /// <summary>When they last had their notifications in front of them.</summary>
    public DateTime? NotificationsSeenAtUtc { get; private set; }

    /// <summary>The emails about notifications so far cover what came up to here.</summary>
    public DateTime? NotificationsMailedAtUtc { get; private set; }

    private User() { } // For EF Core

    public User(string sub, string? name)
    {
        if (string.IsNullOrWhiteSpace(sub))
            throw new ArgumentException("Sub is required", nameof(sub));

        Id = Guid.NewGuid();
        Sub = sub;
        Name = Shortened(name);
        CreatedAtUtc = DateTime.UtcNow;
    }

    /// <summary>Takes the name a token carries. A token without one keeps the stored name. Returns whether it changed.</summary>
    public bool TakeName(string? name)
    {
        if (Shortened(name) is not { } taken || taken == Name)
            return false;
        Name = taken;
        return true;
    }

    public void SeeNotifications(DateTime now) => NotificationsSeenAtUtc = now;

    public void MailNotifications(DateTime upToUtc) => NotificationsMailedAtUtc = upToUtc;

    private static string? Shortened(string? name)
    {
        if (string.IsNullOrWhiteSpace(name))
            return null;
        name = name.Trim();
        return name.Length <= MaxNameLength ? name : name[..MaxNameLength];
    }
}
