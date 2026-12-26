using Chaox.Domain.Simulations;
using FluentValidation;

namespace Chaox.Application.Simulations;

public static class GitHubLinkRule
{
    /// <summary>Refuses anything but the address of a Python file on GitHub (<see cref="GitHubLink"/>), or null.</summary>
    public static IRuleBuilderOptions<T, string?> MustBeGitHubLink<T>(this IRuleBuilder<T, string?> rule) =>
        rule.Must(link => link is null || GitHubLink.IsValid(link))
            .WithMessage($"The GitHub link must be a Python file's, like https://github.com/owner/repository/blob/main/sim.py, with at most {GitHubLink.MaxLength} characters.");
}
