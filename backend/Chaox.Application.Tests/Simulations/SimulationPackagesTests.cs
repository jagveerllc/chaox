using Chaox.Application.Agents;
using Chaox.Domain.Simulations;
using Xunit;

namespace Chaox.Application.Tests.Simulations;

/// <summary>The supported packages a source imports: what the gallery filters by, set on a version with its source.</summary>
public class SimulationPackagesTests
{
    [Theory]
    [InlineData("import numpy as np\nimport chaox as cx\n", "numpy")]
    [InlineData("import os, numpy.linalg as la, networkx\n", "numpy networkx")]
    [InlineData("from scipy.integrate import solve_ivp\nfrom pandas import DataFrame\n", "scipy pandas")]
    [InlineData("def setup(sim):\n    import simpy\n    import mesa as m\n", "simpy mesa")]
    [InlineData("import networkx as nx\r\nimport numpy as np\r\n", "numpy networkx")]
    [InlineData("import numpy as np  # arrays\n", "numpy")]
    [InlineData("import\tnumpy\n", "numpy")]
    [InlineData("import chaox as cx\nimport math, random\n", "")]
    [InlineData("import numpyx\nimport foo.numpy\nfrom numpy_extra import a\nimport foo as numpy\n", "")]
    [InlineData("x = 'import numpy'\n# from scipy import stats\n", "")]
    [InlineData("", "")]
    public void FromSource_ListsTheSupportedImports_InTheirOrder(string source, string expected)
    {
        Assert.Equal(expected, SimulationPackages.Format(SimulationPackages.FromSource(source)));
    }

    [Fact]
    public void StoredForm_RoundTrips()
    {
        Assert.Equal(["numpy", "scipy"], SimulationPackages.Parse("numpy scipy"));
        Assert.Empty(SimulationPackages.Parse(""));
        Assert.Empty(SimulationPackages.Parse(null));
        Assert.True(string.Join(' ', SimulationPackages.Supported).Length <= 100, "the column holds every package");
        Assert.True(SimulationPackages.IsSupported("mesa"));
        Assert.False(SimulationPackages.IsSupported("Numpy"));
        Assert.False(SimulationPackages.IsSupported("torch"));
    }

    [Fact]
    public void AVersion_KeepsItsPackages_WithItsSource()
    {
        var simulation = new Simulation(Guid.NewGuid(), Guid.NewGuid(), "Sim", null, "import numpy as np\n");
        var v1 = simulation.GetCurrentVersion();
        Assert.Equal("numpy", v1.Packages);

        simulation.UpdateCurrentVersionSource("import networkx as nx\nimport numpy as np\n");
        Assert.Equal("numpy networkx", v1.Packages);

        var v2 = simulation.CreateNewVersionFromCurrent();
        Assert.Equal("numpy networkx", v2.Packages);
        simulation.UpdateCurrentVersionSource("import chaox as cx\n");
        Assert.Equal("", v2.Packages);
        Assert.Equal("numpy networkx", v1.Packages);
    }

    [Fact]
    public void TheAgentsExamples_ListTheSameImports() =>
        Assert.Same(SimulationPackages.Supported, AgentContent.SupportedPackages);
}
