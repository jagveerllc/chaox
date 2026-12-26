using Chaox.Domain.Simulations;
using Xunit;

namespace Chaox.Application.Tests.Simulations;

public class GitHubLinkTests
{
    [Theory]
    [InlineData("https://github.com/owner/models/blob/main/sim.py")]
    [InlineData("https://github.com/owner-1/my.models_2/blob/feature/birds/examples/flock%20of%20birds.py")]
    [InlineData("https://github.com/owner/models/blob/3f2a9c1e5b7d/sim(1).py")]
    public void APythonFileOnGitHub_IsALink(string link) => Assert.True(GitHubLink.IsValid(link));

    [Theory]
    [InlineData("")]
    [InlineData("https://github.com/owner/models")]
    [InlineData("https://github.com/owner/models/blob/sim.py")]
    [InlineData("https://github.com/owner/models/tree/main/sims")]
    [InlineData("https://github.com/owner/models/blob/main/data.csv")]
    [InlineData("https://github.com/owner/models/blob/main/sim.py?raw=1")]
    [InlineData("https://github.com/owner/models/blob/main/sim.py#L3")]
    [InlineData("https://github.com/owner/models/blob/main/sim.py\n")]
    [InlineData("https://github.com/owner/models/blob/main/\"onclick=.py")]
    [InlineData("http://github.com/owner/models/blob/main/sim.py")]
    [InlineData("https://github.com.example.com/owner/models/blob/main/sim.py")]
    [InlineData("https://github.com@example.com/owner/models/blob/main/sim.py")]
    [InlineData("javascript:alert(1)//github.com/owner/models/blob/main/sim.py")]
    public void AnythingElse_IsNot(string link) => Assert.False(GitHubLink.IsValid(link));

    [Fact]
    public void ALinkHasAtMost500Characters()
    {
        const string start = "https://github.com/owner/models/blob/main/";
        var longest = start + new string('a', GitHubLink.MaxLength - start.Length - 3) + ".py";

        Assert.True(GitHubLink.IsValid(longest));
        Assert.False(GitHubLink.IsValid(longest.Replace(".py", "a.py")));
    }
}
